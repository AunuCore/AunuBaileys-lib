// New-chat message capping info (HB-795 addendum 95): the
// account's quota for starting individual chats, fetched
// over the recorded Mex query. Wire facts: query id
// 27910975521856601 at data path xwa2_message_capping_info
// with input {type: 'INDIVIDUAL_NEW_CHAT_THREAD'}; the
// payload states total_quota / used_quota /
// capping_status (NONE | CAPPED | FIRST_WARNING |
// SECOND_WARNING) and a cycle timestamp. The pushed
// counterpart already lands through the notifications
// service ('message-capping.update'); this service adds
// the on-demand fetch and the full state derivation.

import type { SessionPort } from '../client/client.js'
import { KernelError } from '../kernel/errors.js'
import type { TypedBus } from '../bus/bus.js'
import type { ServiceEventMap } from './events-config.js'
import type { DomainService } from './host.js'
import { MexTransportService } from './mex-transport.js'

/** Recorded capping statuses (donor state enum). */
export const MESSAGE_CAPPING_STATUSES = ['NONE', 'CAPPED', 'FIRST_WARNING', 'SECOND_WARNING'] as const

export type MessageCappingStatus = (typeof MESSAGE_CAPPING_STATUSES)[number]

export interface MessageCappingState {
	/** The recorded status; 'NONE' when the payload states none. */
	status: MessageCappingStatus
	/** True when the status is CAPPED. */
	capped: boolean
	/** True on FIRST_WARNING / SECOND_WARNING. */
	warned: boolean
	/** True when no total quota is stated (no cap applies). */
	unlimited: boolean
	/** Stated total quota for the cycle, when present. */
	totalQuota?: number
	/** Stated used quota for the cycle, when present. */
	usedQuota?: number
	/** total - used, floored at 0; present only when both quotas are stated. */
	remaining?: number
	/** Epoch milliseconds of the stated cycle timestamp, when present. */
	cycleTimestampMs?: number
}

export const MESSAGE_CAPPING_QUERY_ID = '27910975521856601'
export const MESSAGE_CAPPING_FETCH_PATH = 'xwa2_message_capping_info'
export const MESSAGE_CAPPING_INPUT_TYPE = 'INDIVIDUAL_NEW_CHAT_THREAD'

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)

// fix2430 (HB-795 addendum 162): material carrying a
// definitive refusal field — acknowledged:false or a
// present, non-empty error/errors — states its own
// failure, so a lawful quota payload, session port, query
// slot, bus or emit slot riding beside it must not parse
// or construct as success (the notifications judgement).
// An empty refusal (error 0, an empty list, an empty
// string) states nothing, and a throwing accessor is
// unreadable, hence refused, never a raw escape. A
// callable carrier is judged like any other material.
const hasDefinitiveRefusalField = (value: unknown): boolean => {
	if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
		return false
	}

	try {
		const record = value as Record<string, unknown>
		if (record['acknowledged'] === false) {
			return true
		}

		const errors = record['errors']
		if (Array.isArray(errors) ? errors.length > 0 : errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '') {
			return true
		}

		const error = record['error']
		return error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(Array.isArray(error) && error.length === 0)
	} catch {
		return true
	}
}

/**
 * One quota field, strict like the notifications parse
 * (HB-874): a safe non-negative integer, as a number or a
 * plain decimal string. Absent stays absent; a stated
 * value outside the domain is a malformed payload, never
 * a fabricated 0.
 */
const parseQuota = (value: unknown, field: string): number | undefined => {
	if (value === undefined) {
		return undefined
	}

	if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
		return value
	}

	if (typeof value === 'string' && /^\d+$/.test(value)) {
		const parsed = Number(value)
		if (Number.isSafeInteger(parsed)) {
			return parsed
		}
	}

	throw new KernelError('service/invalid-response', `the message-capping payload stated an unreadable ${field}`, {})
}

const parseStatus = (value: unknown): MessageCappingStatus => {
	if (value === undefined) {
		return 'NONE'
	}

	if (typeof value === 'string' && (MESSAGE_CAPPING_STATUSES as readonly string[]).includes(value)) {
		return value as MessageCappingStatus
	}

	throw new KernelError('service/invalid-response', 'the message-capping payload stated an unknown capping_status', {})
}

/**
 * The cycle timestamp (epoch seconds): the recorded facts
 * state its presence, not its field name, so it is read
 * only under the two names a cycle stamp takes and a
 * stated-but-unreadable value is dropped rather than
 * guessed — the quotas and status carry the verdict.
 */
const parseCycleTimestampMs = (payload: Record<string, unknown>): number | undefined => {
	// fix2061 (HB-795 addendum 146): the seconds value is
	// capped to the domain whose ×1000 stays a safe integer
	// — a maximal safe-integer stamp surfaced as an unsafe,
	// out-of-Date-range millisecond value. Outside the
	// domain it is dropped like an unreadable value.
	const maxCycleSeconds = Math.floor(Number.MAX_SAFE_INTEGER / 1000)
	for (const field of ['cycle_timestamp', 'timestamp']) {
		const value = payload[field]
		if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= maxCycleSeconds) {
			return value * 1000
		}

		if (typeof value === 'string' && /^\d+$/.test(value)) {
			const parsed = Number(value)
			if (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= maxCycleSeconds) {
				return parsed * 1000
			}
		}
	}

	return undefined
}

/**
 * Normalise one message-capping payload to the public
 * state (HB-795 addendum 95): status, capped, warned and
 * unlimited are derived exactly as recorded; remaining is
 * computed only from two stated quotas.
 */
export const parseMessageCappingPayload = (payload: unknown): MessageCappingState => {
	// fix2430: a payload carrying definitive failure fields
	// is a quota read marked failed — deriving CAPPED from
	// it reported a cap the payload itself disowned. It
	// takes the same invalid-response verdict as a
	// malformed payload, never the NONE an error-only
	// payload used to resolve as.
	if (hasDefinitiveRefusalField(payload)) {
		throw new KernelError('service/invalid-response', 'a message-capping payload carrying definitive failure fields cannot be read', {})
	}

	if (!isRecord(payload)) {
		throw new KernelError('service/invalid-response', 'a message-capping payload must be an object', {})
	}

	const totalQuota = parseQuota(payload['total_quota'], 'total_quota')
	const usedQuota = parseQuota(payload['used_quota'], 'used_quota')
	const status = parseStatus(payload['capping_status'])
	const cycleTimestampMs = parseCycleTimestampMs(payload)
	return {
		status,
		capped: status === 'CAPPED',
		warned: status === 'FIRST_WARNING' || status === 'SECOND_WARNING',
		unlimited: totalQuota === undefined,
		...(totalQuota !== undefined ? { totalQuota } : {}),
		...(usedQuota !== undefined ? { usedQuota } : {}),
		...(totalQuota !== undefined && usedQuota !== undefined ? { remaining: Math.max(totalQuota - usedQuota, 0) } : {}),
		...(cycleTimestampMs !== undefined ? { cycleTimestampMs } : {})
	}
}

/**
 * Fetch the new-chat message capping state on demand.
 * The fetch rides the generic Mex transport with the
 * recorded query id, data path and input type; every
 * fetched state is emitted as 'message-capping.update',
 * the same event the pushed updates land on.
 */
export class MessageCappingService implements DomainService {
	readonly name = 'message-capping'
	private readonly mex: MexTransportService
	private disposedFlag = false
	private readonly busEmit: TypedBus<ServiceEventMap>['emit'] | undefined

	constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap>) {
		// fix2430: a port or query slot carrying definitive
		// failure fields is a foundation declared failed —
		// it must not be bound and queried through. The
		// invalid-port verdict is the bus guard's own below;
		// a malformed (non-definitive) port keeps the Mex
		// transport's verdict, so an unreadable query slot
		// is left for that guard to name.
		if (hasDefinitiveRefusalField(port)) {
			throw new KernelError('service/invalid-port', 'MessageCappingService port carrying definitive failure fields cannot be used', {})
		}

		let querySlot: unknown
		try {
			querySlot = (port as { query?: unknown } | null | undefined)?.query
		} catch {
			querySlot = undefined
		}

		if (hasDefinitiveRefusalField(querySlot)) {
			throw new KernelError('service/invalid-port', 'MessageCappingService port.query carrying definitive failure fields cannot be used', {})
		}

		this.mex = new MexTransportService(port)
		if (bus !== undefined) {
			if (hasDefinitiveRefusalField(bus)) {
				throw new KernelError('service/invalid-port', 'MessageCappingService bus carrying definitive failure fields cannot be used', {})
			}

			let emit: unknown
			try {
				emit = (bus as TypedBus<ServiceEventMap>).emit
			} catch {
				throw new KernelError('service/invalid-port', 'MessageCappingService bus.emit could not be read', {})
			}

			if (hasDefinitiveRefusalField(emit)) {
				throw new KernelError('service/invalid-port', 'MessageCappingService bus.emit carrying definitive failure fields cannot be used', {})
			}

			if (typeof emit !== 'function') {
				throw new KernelError('service/invalid-port', 'MessageCappingService bus must be an event bus with an emit() method', {})
			}

			try {
				this.busEmit = (emit as TypedBus<ServiceEventMap>['emit']).bind(bus)
			} catch {
				throw new KernelError('service/invalid-port', 'MessageCappingService bus.emit could not be bound', {})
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

	/** Fetch the current new-chat capping state and emit it. */
	async fetchNewChatMessageCap(): Promise<MessageCappingState> {
		if (this.disposedFlag) {
			throw new KernelError('service/disposed', 'the message capping service has been disposed', {})
		}

		const payload = await this.mex.executeMexQuery<unknown>(
			{ type: MESSAGE_CAPPING_INPUT_TYPE },
			MESSAGE_CAPPING_QUERY_ID,
			MESSAGE_CAPPING_FETCH_PATH
		)
		const state = parseMessageCappingPayload(payload)
		this.busEmit?.('message-capping.update', {
			...(state.totalQuota !== undefined ? { cap: state.totalQuota } : {}),
			...(state.usedQuota !== undefined ? { usedQuota: state.usedQuota } : {}),
			status: state.status,
			capped: state.capped,
			warned: state.warned,
			unlimited: state.unlimited,
			...(state.remaining !== undefined ? { remaining: state.remaining } : {}),
			...(state.cycleTimestampMs !== undefined ? { cycleTimestampMs: state.cycleTimestampMs } : {})
		})
		return state
	}
}
