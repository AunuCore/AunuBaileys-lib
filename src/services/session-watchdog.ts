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
//     fired episode with a single 'recovered' report.

import type { TypedBus } from '../bus/bus.js'
import { KernelError } from '../kernel/errors.js'
import { settleThenable } from '../kernel/thenable.js'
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

const probeOrFalse = (probe: () => boolean): boolean => {
	try {
		// HB-729 addendum 7: only the boolean true proves the
		// session usable — a truthy non-boolean probe result
		// ('false' from an untyped host) read as "connected"
		// and fired the deaf-session report on no evidence.
		return probe() === true
	} catch {
		// A throwing probe proves nothing about the session; treating
		// it as "not usable" suppresses the report instead of firing
		// one on no evidence.
		return false
	}
}

// HB-795 add. 24: the quiet episode is a property of the
// bus's session, not of one watchdog instance — two
// watchdogs over one bus each reported the same deaf
// episode. Instances over one bus share the episode
// clock and the fired flag (per-module-copy coordination,
// like the version store's shared chain); the first
// report wins and one recovered report closes it.
interface SharedWatchdogEpisode {
	lastInboundAt: number
	firedForEpisode: boolean
}

const sharedEpisodeByBus = new WeakMap<object, SharedWatchdogEpisode>()

export class SessionWatchdogService implements DomainService {
	readonly name = 'session-watchdog'

	private readonly emit: TypedBus<ServiceEventMap>['emit']
	private readonly quietAfterMs: number
	private readonly checkIntervalMs: number
	private readonly isConnected: () => boolean
	private readonly isHealthy: () => boolean
	private readonly nowFn: () => number
	private readonly shared: SharedWatchdogEpisode

	private timer: ReturnType<typeof setInterval> | undefined

	constructor(options: SessionWatchdogOptions) {
		// HB-975 addendum 29: an array is not an options record.
		if (!options || typeof options !== 'object' || Array.isArray(options)) {
			throw new KernelError('service/invalid-request', 'SessionWatchdogService requires an options object with a bus', {})
		}

		// HB-1004 addenda 134/141: a throwing bus/emit/option
		// getter takes the same structured refusal as a missing
		// emit function.
		const hostRead = <T>(read: () => T): T => {
			try {
				return read()
			} catch (error) {
				if (error instanceof KernelError) {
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
			typeof bus === 'object' && bus !== null && !Array.isArray(bus) ? (bus as TypedBus<ServiceEventMap>).emit : undefined
		)
		if (typeof emit !== 'function') {
			throw new KernelError('service/invalid-request', 'SessionWatchdogService requires a bus with an emit function', {})
		}

		this.emit = emit.bind(bus)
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
		if (isConnected !== undefined && typeof isConnected !== 'function') {
			throw new KernelError('service/invalid-request', 'SessionWatchdogService isConnected must be a function when supplied', {
				received: typeof isConnected
			})
		}

		if (isHealthy !== undefined && typeof isHealthy !== 'function') {
			throw new KernelError('service/invalid-request', 'SessionWatchdogService isHealthy must be a function when supplied', {
				received: typeof isHealthy
			})
		}

		if (now !== undefined && typeof now !== 'function') {
			throw new KernelError('service/invalid-request', 'SessionWatchdogService now must be a function when supplied', {
				received: typeof now
			})
		}

		this.isConnected = typeof isConnected === 'function' ? isConnected : () => true
		this.isHealthy = typeof isHealthy === 'function' ? isHealthy : () => true
		this.nowFn = typeof now === 'function' ? now : Date.now
		// The episode clock starts at construction: a session that has
		// never carried traffic is quiet from the moment the watchdog
		// begins watching it, not from some earlier epoch. A
		// sibling watchdog over the same bus joins the
		// episode already running (HB-795 add. 24).
		let shared = sharedEpisodeByBus.get(bus as object)
		if (shared === undefined) {
			shared = { lastInboundAt: this.safeNow(), firedForEpisode: false }
			sharedEpisodeByBus.set(bus as object, shared)
		}

		this.shared = shared
	}

	start(): void {
		if (this.timer !== undefined) {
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
		if (this.timer !== undefined) {
			clearInterval(this.timer)
			this.timer = undefined
		}
	}

	/** Record inbound activity: re-arms the episode and closes a fired one with one 'recovered' report. */
	markInbound(): void {
		this.shared.lastInboundAt = this.safeNow()
		if (this.shared.firedForEpisode) {
			// HB-698 addendum 29: close the episode BEFORE the
			// emit — a handler calling markInbound (or
			// checkNow) from inside the recovered report used
			// to re-enter with the episode still fired and
			// emit a second report for the same episode. A
			// throwing emit re-arms the episode so the next
			// markInbound retries the report (HB-676 add. 30).
			this.shared.firedForEpisode = false
			try {
				// HB-676 addendum 79: settle the emit result —
				// a host bus whose emit is async (assignable
				// to void) and rejects orphaned that
				// rejection with no owner. A synchronous
				// throw still lands in the catch below.
				settleThenable(this.emit('session.watchdog', { state: 'recovered' }))
			} catch {
				this.shared.firedForEpisode = true
			}
		}
	}

	/** One synchronous check; returns true exactly when it emitted a deaf report. */
	checkNow(): boolean {
		if (!probeOrFalse(this.isConnected) || !probeOrFalse(this.isHealthy)) {
			return false
		}

		const quietForMs = this.safeNow() - this.shared.lastInboundAt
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
			settleThenable(this.emit('session.watchdog', { state: 'deaf', detail: `no inbound traffic for ${quietForMs}ms` }))
		} catch {
			if (this.shared.lastInboundAt === episodeStamp) {
				this.shared.firedForEpisode = false
			}
			return false
		}

		return true
	}

	getState(): SessionWatchdogState {
		return {
			lastInboundAt: this.shared.lastInboundAt,
			quietForMs: this.safeNow() - this.shared.lastInboundAt,
			running: this.timer !== undefined,
			firedForEpisode: this.shared.firedForEpisode
		}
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
