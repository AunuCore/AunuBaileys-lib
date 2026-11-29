// L4 identity: LID <-> phone-number mapping and per-content addressing
// rules. LID-first by design (see spec/send-receive-pipeline.md).
//
// The addressing rule encoded here comes from a live finding (26 Nov
// 2026): certain exotic content kinds are echoed by the server but never
// rendered when addressed to a LID — those kinds must be sent to the
// phone-number form. The rule is data in this module, not folklore.

import { parseJid } from '../kernel/codec/jid.js'
import { ConfigError, KernelError } from '../kernel/errors.js'
import { BoundedMap } from '../store/bounded-map.js'

export type AddressKind = 'user-pn' | 'user-lid' | 'group' | 'broadcast' | 'newsletter' | 'other'

/** Classify an address by its server part. */
export const classifyAddress = (jid: string): AddressKind => {
	const parsed = parseJid(jid)
	if (!parsed) {
		return 'other'
	}

	switch (parsed.server) {
		case 's.whatsapp.net':
		case 'hosted':
			return 'user-pn'
		case 'lid':
		case 'hosted.lid':
			return 'user-lid'
		case 'g.us':
			return 'group'
		case 'broadcast':
			return 'broadcast'
		case 'newsletter':
			return 'newsletter'
		default:
			return 'other'
	}
}

/**
 * Content kinds that must be addressed to the phone-number form because
 * they do not render when addressed to a LID. Extend only with a spec
 * entry in spec/content-catalog.md. The catalogued PN-required kinds
 * are the interactive family: `interactive`, `buttons` and `list` carry
 * the "PN form required" addressing rule, and `a2ui` inherits it as the
 * same render-risk family. Kinds the catalog marks as following the
 * chat mode (for example `album`) do not belong here, and a kind with
 * no catalog entry at all has no basis for an entry here either
 * (invariant D).
 */
export const PN_ONLY_CONTENT_KINDS: ReadonlySet<string> = new Set(['interactive', 'a2ui', 'buttons', 'list'])

export interface OutboundAddressInput {
	contentKind: string
	/** The chat/peer address as the caller knows it (either form). */
	address: string
	/** The alternate form of the same peer, when known. */
	alternateAddress?: string
	/**
	 * Explicit, recorded exception to the PN-only rule (spec
	 * send-receive-pipeline.md Bagian 9): when the PN form is unknown the
	 * send is normally held; setting this lets it proceed to the LID form
	 * anyway, and the returned decision carries held: false under the
	 * 'pn-only-content-unresolved' rule so the exception stays observable.
	 */
	allowLidWhenPnUnknown?: boolean
}

export interface OutboundAddressDecision {
	address: string
	/** True when the address was rewritten to satisfy an addressing rule. */
	rewritten: boolean
	rule?: string
	/**
	 * True when the send must be held: a PN-only kind whose PN form is
	 * unknown must not be sent to the LID form (Bagian 9). Present only on
	 * decisions under the 'pn-only-content-unresolved' rule.
	 */
	held?: boolean
}

/**
 * Decide the wire address for an outbound content kind. When a PN-only
 * kind targets a LID and the PN form is known, the PN form wins. When it
 * is not known the decision is held (Bagian 9): the caller must resolve
 * the peer's identity instead of sending to the LID form and hoping the
 * content renders, unless it explicitly opted into the LID exception.
 * Malformed input is rejected with a structured error, never a raw
 * TypeError from dereferencing caller data.
 */
export const resolveOutboundAddress = (input: OutboundAddressInput): OutboundAddressDecision => {
	if (
		!input ||
		typeof input !== 'object' ||
		typeof input.address !== 'string' ||
		input.address.length === 0 ||
		typeof input.contentKind !== 'string' ||
		(input.alternateAddress !== undefined && typeof input.alternateAddress !== 'string')
	) {
		throw new KernelError(
			'identity/invalid-outbound-input',
			'outbound address input must be an object with a non-empty string address and a string contentKind'
		)
	}

	const kind = classifyAddress(input.address)
	if (kind === 'user-lid' && PN_ONLY_CONTENT_KINDS.has(input.contentKind)) {
		if (input.alternateAddress && classifyAddress(input.alternateAddress) === 'user-pn') {
			return { address: input.alternateAddress, rewritten: true, rule: 'pn-only-content' }
		}

		return {
			address: input.address,
			rewritten: false,
			rule: 'pn-only-content-unresolved',
			held: input.allowLidWhenPnUnknown !== true
		}
	}

	return { address: input.address, rewritten: false }
}

/**
 * Bidirectional LID<->PN map with a hard entry bound and LRU eviction
 * (Bagian A). Keys are stored device-stripped so device variants of the
 * same peer share one mapping.
 */
export class IdentityMap {
	private readonly byPn: BoundedMap<string, string>
	private readonly byLid: BoundedMap<string, string>

	constructor(maxEntries = 100_000) {
		// Sanitised here so a bad bound surfaces as a structured config
		// error instead of the store layer's raw throw. The default is the
		// identity-cache budget in spec/resource-budget.md Bagian 4.
		if (!Number.isInteger(maxEntries) || maxEntries < 1) {
			throw new ConfigError(
				'invalid-max-entries',
				`IdentityMap maxEntries must be a positive integer, got ${String(maxEntries)}`
			)
		}

		this.byPn = new BoundedMap({ maxEntries })
		this.byLid = new BoundedMap({ maxEntries })
	}

	private stripDevice(jid: string): string {
		const parsed = parseJid(jid)
		if (!parsed) {
			return jid
		}

		return `${parsed.user}@${parsed.server}`
	}

	link(pnJid: string, lidJid: string): void {
		if (classifyAddress(pnJid) !== 'user-pn' || classifyAddress(lidJid) !== 'user-lid') {
			throw new KernelError(
				'identity/invalid-link',
				'link requires a phone-number-form address first and a LID-form address second'
			)
		}

		const pn = this.stripDevice(pnJid)
		const lid = this.stripDevice(lidJid)
		// Re-linking either side must not leave a stale reverse entry
		// pointing at the peer this side no longer maps to.
		const previousLid = this.byPn.get(pn)
		if (previousLid !== undefined && previousLid !== lid) {
			this.byLid.delete(previousLid)
		}

		const previousPn = this.byLid.get(lid)
		if (previousPn !== undefined && previousPn !== pn) {
			this.byPn.delete(previousPn)
		}

		this.byPn.set(pn, lid)
		this.byLid.set(lid, pn)
	}

	lidFor(pnJid: string): string | undefined {
		const pn = this.stripDevice(pnJid)
		const lid = this.byPn.get(pn)
		if (lid === undefined) {
			return undefined
		}

		// The two directions evict independently; a forward entry whose
		// reverse entry is gone (or re-pointed) is not a usable mapping.
		if (this.byLid.get(lid) !== pn) {
			this.byPn.delete(pn)
			return undefined
		}

		return lid
	}

	pnFor(lidJid: string): string | undefined {
		const lid = this.stripDevice(lidJid)
		const pn = this.byLid.get(lid)
		if (pn === undefined) {
			return undefined
		}

		if (this.byPn.get(pn) !== lid) {
			this.byLid.delete(lid)
			return undefined
		}

		return pn
	}

	get size(): number {
		return this.byPn.size
	}

	clear(): void {
		this.byPn.clear()
		this.byLid.clear()
	}
}
