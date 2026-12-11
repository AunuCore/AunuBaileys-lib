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
		return probe()
	} catch {
		// A throwing probe proves nothing about the session; treating
		// it as "not usable" suppresses the report instead of firing
		// one on no evidence.
		return false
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

	private lastInboundAt: number
	private firedForEpisode = false
	private timer: ReturnType<typeof setInterval> | undefined

	constructor(options: SessionWatchdogOptions) {
		const bus = (options as SessionWatchdogOptions | null | undefined)?.bus
		// HB-1004 add. 47: snapshot emit once, bound — storing the live
		// bus and re-reading emit at report time let a getter swap in a
		// non-function after validation, so checkNow threw a raw
		// TypeError with the episode already marked fired and the deaf
		// report burned.
		const emit = typeof bus === 'object' && bus !== null ? (bus as TypedBus<ServiceEventMap>).emit : undefined
		if (typeof emit !== 'function') {
			throw new KernelError('service/invalid-request', 'SessionWatchdogService requires a bus with an emit function', {})
		}

		this.emit = emit.bind(bus)
		// HB-1004 addendum 59: pin every option exactly once —
		// typeof-checking a probe and then re-reading it for the
		// assignment let a getter answer a function first and a
		// non-function (or a throw) second, so construction
		// passed and the first check died raw.
		const quietAfterMs = options.quietAfterMs
		const checkIntervalMs = options.checkIntervalMs
		const isConnected = options.isConnected
		const isHealthy = options.isHealthy
		const now = options.now
		this.quietAfterMs = sanitisePositiveMs(quietAfterMs, DEFAULT_SESSION_WATCHDOG_QUIET_AFTER_MS)
		this.checkIntervalMs = sanitisePositiveMs(checkIntervalMs, DEFAULT_SESSION_WATCHDOG_CHECK_INTERVAL_MS)
		this.isConnected = typeof isConnected === 'function' ? isConnected : () => true
		this.isHealthy = typeof isHealthy === 'function' ? isHealthy : () => true
		this.nowFn = typeof now === 'function' ? now : Date.now
		// The episode clock starts at construction: a session that has
		// never carried traffic is quiet from the moment the watchdog
		// begins watching it, not from some earlier epoch.
		this.lastInboundAt = this.safeNow()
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
		this.lastInboundAt = this.safeNow()
		if (this.firedForEpisode) {
			// HB-676 add. 30: isolate a throwing host bus.emit and
			// clear the episode only once the recovered report
			// actually left — clearing first burned the report
			// and threw raw into the inbound path.
			try {
				this.emit('session.watchdog', { state: 'recovered' })
				this.firedForEpisode = false
			} catch {
				// Episode stays fired; the next markInbound retries
				// the recovered report.
			}
		}
	}

	/** One synchronous check; returns true exactly when it emitted a deaf report. */
	checkNow(): boolean {
		if (!probeOrFalse(this.isConnected) || !probeOrFalse(this.isHealthy)) {
			return false
		}

		const quietForMs = this.safeNow() - this.lastInboundAt
		if (!Number.isFinite(quietForMs) || quietForMs < this.quietAfterMs || this.firedForEpisode) {
			return false
		}

		// HB-676 add. 30: isolate a throwing host bus.emit and mark
		// the episode fired only once the deaf report actually
		// left — marking first burned the report (never retried)
		// and threw raw to the caller / interval.
		try {
			this.emit('session.watchdog', { state: 'deaf', detail: `no inbound traffic for ${quietForMs}ms` })
		} catch {
			return false
		}

		this.firedForEpisode = true
		return true
	}

	getState(): SessionWatchdogState {
		return {
			lastInboundAt: this.lastInboundAt,
			quietForMs: this.safeNow() - this.lastInboundAt,
			running: this.timer !== undefined,
			firedForEpisode: this.firedForEpisode
		}
	}

	private safeNow(): number {
		let value: number
		try {
			value = this.nowFn()
		} catch {
			return Date.now()
		}

		return Number.isFinite(value) ? value : Date.now()
	}
}
