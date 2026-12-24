// Account reachout-timelock (HB-1088 allocation, batch
// 3.0.28): the server's outbound-reach restriction state,
// fetched over the recorded Mex query and pushed by the
// recorded Mex notification operation. Wire facts: query
// id 23983697327930364 at data path
// xwa2_fetch_account_reachout_timelock with empty
// variables; the notification operation
// NotificationUserReachoutTimelockUpdate carries the same
// payload under xwa2_notify_account_reachout_timelock.
// Payload fields: is_active, time_enforcement_ends
// (epoch seconds as a string; '0' or absent = no stated
// expiry), enforcement_type.

import type { SessionPort } from '../client/client.js'
import { KernelError } from '../kernel/errors.js'
import type { TypedBus } from '../bus/bus.js'
import type { ServiceEventMap } from './events-config.js'
import type { DomainService } from './host.js'
import { MexTransportService } from './mex-transport.js'

/** Recorded enforcement categories (donor state enum). */
export const REACHOUT_ENFORCEMENT_TYPES = [
	'BIZ_COMMERCE_VIOLATION_ALCOHOL',
	'BIZ_COMMERCE_VIOLATION_ADULT',
	'BIZ_COMMERCE_VIOLATION_ANIMALS',
	'BIZ_COMMERCE_VIOLATION_BODY_PARTS_FLUIDS',
	'BIZ_COMMERCE_VIOLATION_DATING',
	'BIZ_COMMERCE_VIOLATION_DIGITAL_SERVICES_PRODUCTS',
	'BIZ_COMMERCE_VIOLATION_DRUGS',
	'BIZ_COMMERCE_VIOLATION_DRUGS_ONLY_OTC',
	'BIZ_COMMERCE_VIOLATION_GAMBLING',
	'BIZ_COMMERCE_VIOLATION_HEALTHCARE',
	'BIZ_COMMERCE_VIOLATION_REAL_FAKE_CURRENCY',
	'BIZ_COMMERCE_VIOLATION_SUPPLEMENTS',
	'BIZ_COMMERCE_VIOLATION_TOBACCO',
	'BIZ_COMMERCE_VIOLATION_VIOLENT_CONTENT',
	'BIZ_COMMERCE_VIOLATION_WEAPONS',
	'BIZ_QUALITY',
	'DEFAULT',
	'WEB_COMPANION_ONLY'
] as const

export type ReachoutEnforcementType = (typeof REACHOUT_ENFORCEMENT_TYPES)[number]

export interface ReachoutTimelockState {
	isActive: boolean
	/** Epoch milliseconds the enforcement ends; absent when unrestricted or unstated. */
	timeEnforcementEndsMs?: number
	enforcementType: ReachoutEnforcementType
}

export const REACHOUT_TIMELOCK_QUERY_ID = '23983697327930364'
export const REACHOUT_TIMELOCK_FETCH_PATH = 'xwa2_fetch_account_reachout_timelock'
export const REACHOUT_TIMELOCK_NOTIFY_PATH = 'xwa2_notify_account_reachout_timelock'
export const REACHOUT_TIMELOCK_NOTIFY_OPERATION = 'NotificationUserReachoutTimelockUpdate'

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)

// fix2493 (HB-856 addendum 8): the definitive failure
// fields — acknowledged false, or a non-empty
// error/errors — beside lawful material mark that
// material's read as failed. A throwing accessor is a
// failure verdict.
const hasDefinitiveFailureFields = (value: unknown): boolean => {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
		return false
	}

	try {
		const record = value as { acknowledged?: unknown; error?: unknown; errors?: unknown }
		if (record.acknowledged === false) {
			return true
		}

		const isRefusal = (field: unknown): boolean =>
			field !== undefined && field !== null && field !== false && field !== 0 && field !== '' && !(Array.isArray(field) && field.length === 0)
		return isRefusal(record.error) || isRefusal(record.errors)
	} catch {
		return true
	}
}

const parseEnforcementType = (value: unknown): ReachoutEnforcementType =>
	typeof value === 'string' && (REACHOUT_ENFORCEMENT_TYPES as readonly string[]).includes(value)
		? (value as ReachoutEnforcementType)
		: 'DEFAULT'

const parseEnforcementEnds = (value: unknown): number | undefined => {
	if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
		return Math.floor(value) * 1000
	}

	if (typeof value === 'string' && value !== '0' && /^\d+$/.test(value)) {
		const seconds = Number.parseInt(value, 10)
		return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined
	}

	return undefined
}

/**
 * Normalise one reachout payload (fetch result or
 * notification body) to the public state. An inactive
 * payload always reads as unrestricted (DEFAULT, no
 * expiry); an active payload without a stated expiry
 * defaults to now + 60s, the recorded client behaviour.
 */
export const parseReachoutTimelockPayload = (payload: unknown, nowMs: number = Date.now()): ReachoutTimelockState => {
	// fix2493 (HB-856 addendum 8): a payload carrying
	// definitive failure fields is a payload read marked
	// failed — it never reads as active (or inactive)
	// from beside its own refusal.
	if (hasDefinitiveFailureFields(payload) || !isRecord(payload)) {
		throw new KernelError('reachout/invalid-payload', 'a reachout timelock payload must be an object', {})
	}

	if (payload['is_active'] !== true) {
		return { isActive: false, enforcementType: 'DEFAULT' }
	}

	return {
		isActive: true,
		timeEnforcementEndsMs: parseEnforcementEnds(payload['time_enforcement_ends']) ?? nowMs + 60_000,
		enforcementType: parseEnforcementType(payload['enforcement_type'])
	}
}

/**
 * Fetch + observe the account reachout timelock. The
 * fetch rides the generic Mex transport with the recorded
 * query id and data path; every fetched state is emitted
 * as 'reachout-timelock.update'. Pushed updates arrive
 * through the notifications service, which emits the same
 * event from the same parser.
 */
export class ReachoutTimelockService implements DomainService {
	readonly name = 'reachout-timelock'
	private readonly mex: MexTransportService
	private disposedFlag = false
	private readonly busEmit: TypedBus<ServiceEventMap>['emit'] | undefined

	constructor(
		port: SessionPort,
		bus?: TypedBus<ServiceEventMap>,
		private readonly nowMs: () => number = () => Date.now()
	) {
		this.mex = new MexTransportService(port)
		if (bus !== undefined) {
			let emit: unknown
			try {
				emit = (bus as TypedBus<ServiceEventMap>).emit
			} catch {
				throw new KernelError('service/invalid-port', 'ReachoutTimelockService bus.emit could not be read', {})
			}

			if (typeof emit !== 'function') {
				throw new KernelError('service/invalid-port', 'ReachoutTimelockService bus must be an event bus with an emit() method', {})
			}

			try {
				this.busEmit = (emit as TypedBus<ServiceEventMap>['emit']).bind(bus)
			} catch {
				throw new KernelError('service/invalid-port', 'ReachoutTimelockService bus.emit could not be bound', {})
			}
		}
	}

	start(): void {
		this.disposedFlag = false
		this.mex.start()
	}

	dispose(): void {
		this.disposedFlag = true
		this.mex.dispose()
	}

	/** Fetch the current reachout timelock state and emit it. */
	async fetchAccountReachoutTimelock(): Promise<ReachoutTimelockState> {
		if (this.disposedFlag) {
			throw new KernelError('service/disposed', 'the reachout timelock service has been disposed', {})
		}

		const payload = await this.mex.executeMexQuery<unknown>({}, REACHOUT_TIMELOCK_QUERY_ID, REACHOUT_TIMELOCK_FETCH_PATH)
		const state = parseReachoutTimelockPayload(payload, this.nowMs())
		this.busEmit?.('reachout-timelock.update', state)
		return state
	}
}
