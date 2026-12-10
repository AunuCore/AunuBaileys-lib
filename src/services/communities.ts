// Community domain service.
//
// Wire facts (namespace, stanza shapes, response layout) follow the
// recorded protocol facts for the 'w:g2' namespace. Communities ride
// the same namespace as groups but answer with a <community> payload
// node and a few community-only child tags (linked_parent,
// sub_groups, community_join), so the parsing and error policy mirror
// the group service: a response without the expected payload node is
// a structured error, and per-participant outcomes are read from the
// response stanza — a participant the server marks with an error
// attribute keeps that status, never a fabricated '200'.

import { randomBytes } from 'node:crypto'

import type { TypedBus } from '../bus/bus.js'
import type { SessionPort } from '../client/client.js'
import type { BinaryNode } from '../kernel/codec/node.js'
import { KernelError } from '../kernel/errors.js'
import type { ServiceEventMap } from './events-config.js'
import { parseGroupNode, type GroupMetadata, type GroupParticipant, type ParticipantAction, type ParticipantOutcome } from './groups.js'
import type { DomainService } from './host.js'
import { GROUP_SERVER_JID, IqClient, attrOf, childOf, childrenNamed, participantIdOf, textOf } from './iq.js'

export interface CommunityMetadata {
	id: string
	subject: string
	owner?: string
	creation?: number
	size: number
	participants: GroupParticipant[]
	announce: boolean
	restrict: boolean
	joinApprovalMode: boolean
	isCommunity: boolean
	linkedParent?: string
	description?: string
	descriptionId?: string
	ephemeralDuration?: number
	/**
	 * Omitted when the community node carries a member_add_mode text
	 * that is not one of the two recorded values — surfacing the
	 * restrictive default for a text the server never recorded would
	 * fabricate the setting. An ABSENT child keeps the restrictive
	 * 'admin' default (mirrors the group parser).
	 */
	memberAddMode?: 'admin' | 'all_member'
	addressingMode?: string
}

/** One linked sub-group entry of a community (the <sub_groups> listing shape). */
export interface CommunityLinkedGroup {
	id: string
	subject: string
	creation?: number
	owner?: string
	size?: number
}

export interface CommunityLinkedGroupsResult {
	communityJid: string
	isCommunity: boolean
	linkedGroups: CommunityLinkedGroup[]
}

/** Message-key-like handle of the invite message being accepted (only `chat` rides the stanza). */
export interface CommunityInviteKeyInput {
	chat: string
	id?: string
	fromMe?: boolean
	participant?: string
}

export interface CommunityInviteMessageInput {
	groupJid: string
	inviteCode: string
	inviteExpiration?: number
}

export type CommunityRequestAction = 'approve' | 'reject'
export type CommunitySetting = 'announcement' | 'not_announcement' | 'locked' | 'unlocked'
export type CommunityMemberAddMode = 'admin_add' | 'all_member_add'
export type CommunityJoinApprovalState = 'on' | 'off'

const MAX_PARTICIPANTS = 1024

/** Cap on communities taken from one participating result (invariant A: every collection is bounded). */
const MAX_COMMUNITIES = 2048

/** Cap on membership-approval requests read from one response. */
const MAX_APPROVAL_REQUESTS = 1024

/** Longest disappearing-message duration the server offers (90 days), mirroring the group guard. */
const MAX_EPHEMERAL_DURATION_SECONDS = 7_776_000

const newDescriptionId = (): string => randomBytes(6).toString('hex')

const newKey = (): string => randomBytes(10).toString('hex')

/**
 * One normalization for community/group ids: a bare id keys as the
 * full @g.us jid everywhere (mirrors the group choke point). A
 * non-string id is refused here with a structured error instead of
 * surfacing later as a raw TypeError.
 */
const normalizeId = (id: string): string => {
	if (typeof id !== 'string') {
		throw new KernelError('service/invalid-request', 'a community id must be a string', {})
	}

	return id.includes('@') ? id : `${id}@g.us`
}

const assertNonEmptyString = (value: unknown, what: string): string => {
	if (typeof value !== 'string' || value.length === 0) {
		throw new KernelError('service/invalid-request', `${what} must be a non-empty string`, {})
	}

	return value
}

/**
 * Validate a participant list before any stanza is sent: an element
 * that is not a non-empty string would otherwise go out as a
 * <participant> whose jid the encoder drops, so the call would
 * resolve as if that member had been processed. An oversize list is
 * refused loudly — one stanza makes one change, so splitting it
 * would silently change the operation's meaning.
 */
const assertParticipants = (participants: string[], what: string): void => {
	if (!Array.isArray(participants) || participants.length === 0) {
		throw new KernelError('service/invalid-request', `${what} requires at least one participant`, {})
	}

	for (const participant of participants) {
		if (typeof participant !== 'string' || participant.length === 0) {
			throw new KernelError('service/invalid-request', `${what} participants must be non-empty string jids`, {})
		}
	}

	if (participants.length > MAX_PARTICIPANTS) {
		throw new KernelError(
			'service/invalid-request',
			`${what} accepts at most ${MAX_PARTICIPANTS} participants per call, got ${participants.length}`,
			{ count: participants.length, max: MAX_PARTICIPANTS }
		)
	}
}

/**
 * Strict non-negative integer parse for server-supplied values that
 * are surfaced to the host as facts (mirrors the group parser): a
 * value that is not a finite non-negative number is rejected as
 * undefined, so the caller can omit the field instead of surfacing
 * a fabricated 0 the server never sent.
 */
const strictNonNegativeInt = (value: unknown): number | undefined => {
	// Only a plain decimal integer states a count or a stamp:
	// Number() alone would also accept hex ('0x10'), fractions
	// ('1.5'), exponents ('1e400' -> Infinity), whitespace (' '
	// -> 0) and unsafe integers (rounded), and clamping or
	// truncating those would fabricate a value the server never
	// sent.
	if (typeof value === 'number') {
		return Number.isSafeInteger(value) && value >= 0 ? value : undefined
	}

	if (typeof value !== 'string' || !/^\d+$/.test(value)) {
		return undefined
	}

	const parsed = Number(value)
	return Number.isSafeInteger(parsed) ? parsed : undefined
}

/** Parse one <community> node into metadata; throws a structured error when malformed. */
export const parseCommunityNode = (community: BinaryNode | undefined): CommunityMetadata => {
	if (!community) {
		throw new KernelError('communities/invalid-response', 'community response carried no community node', {})
	}

	const rawId = attrOf(community, 'id')
	if (!rawId) {
		throw new KernelError('communities/invalid-response', 'community node carried no id', {})
	}

	const id = normalizeId(rawId)
	const participants: GroupParticipant[] = []
	for (const entry of childrenNamed(community, 'participant').slice(0, MAX_PARTICIPANTS)) {
		const participantId = participantIdOf(entry)
		if (!participantId) {
			continue
		}

		const participant: GroupParticipant = { id: participantId }
		const admin = attrOf(entry, 'type')
		if (admin !== undefined) {
			participant.admin = admin
		}

		const phoneNumber = attrOf(entry, 'phone_number')
		if (phoneNumber !== undefined) {
			participant.phoneNumber = phoneNumber
		}

		const lid = attrOf(entry, 'lid')
		if (lid !== undefined) {
			participant.lid = lid
		}

		participants.push(participant)
	}

	// A size attribute that does not parse strictly is not a size
	// the server stated; fall back to the participant count, the
	// same fallback the group parser uses.
	// HB-897 add. 3: the strict helper rejects the
	// non-decimal-integer forms Number() used to accept (' ',
	// '0x10', '1.5'), so those fall back to the participant
	// count like any other unstated size.
	const size = strictNonNegativeInt(attrOf(community, 'size')) ?? participants.length

	const metadata: CommunityMetadata = {
		id,
		subject: attrOf(community, 'subject') ?? '',
		size,
		participants,
		announce: childOf(community, 'announcement') !== undefined,
		restrict: childOf(community, 'locked') !== undefined,
		joinApprovalMode: childOf(community, 'membership_approval_mode') !== undefined,
		// A community node is marked by its <parent> child; a node
		// that instead names a default sub-community or a linked
		// parent is the same kind of node seen from the other side.
		isCommunity:
			childOf(community, 'parent') !== undefined ||
			childOf(community, 'default_sub_community') !== undefined ||
			childOf(community, 'linked_parent') !== undefined
	}

	// Only the two recorded member_add_mode texts state a mode; an
	// absent child keeps the restrictive 'admin' default, and a
	// present-but-unrecorded text leaves the field unstated instead
	// of inventing one (mirrors the group parser).
	const memberAddText = textOf(childOf(community, 'member_add_mode'))
	if (memberAddText === undefined || memberAddText === 'admin_add') {
		metadata.memberAddMode = 'admin'
	} else if (memberAddText === 'all_member_add') {
		metadata.memberAddMode = 'all_member'
	}

	const owner = attrOf(community, 'creator')
	if (owner !== undefined) {
		metadata.owner = owner
	}

	const creation = attrOf(community, 'creation')
	if (creation !== undefined) {
		const parsed = strictNonNegativeInt(creation)
		if (parsed !== undefined) {
			metadata.creation = parsed
		}
	}

	const ephemeral = attrOf(childOf(community, 'ephemeral'), 'expiration')
	if (ephemeral !== undefined) {
		const parsed = strictNonNegativeInt(ephemeral)
		if (parsed !== undefined) {
			metadata.ephemeralDuration = parsed
		}
	}

	const descNode = childOf(community, 'description')
	if (descNode) {
		const description = textOf(childOf(descNode, 'body'))
		if (description !== undefined) {
			metadata.description = description
		}

		const descriptionId = attrOf(descNode, 'id')
		if (descriptionId !== undefined) {
			metadata.descriptionId = descriptionId
		}
	}

	const linkedParent = attrOf(childOf(community, 'linked_parent'), 'jid')
	if (linkedParent !== undefined) {
		metadata.linkedParent = linkedParent
	}

	const addressingMode = textOf(childOf(community, 'addressing_mode'))
	if (addressingMode !== undefined) {
		metadata.addressingMode = addressingMode
	}

	return metadata
}

/** Read the per-participant outcomes under one named response node. */
const parseParticipantOutcomes = (node: BinaryNode | undefined, operation: string): ParticipantOutcome[] => {
	if (!node) {
		throw new KernelError('communities/invalid-response', `${operation} response carried no outcome node`, {})
	}

	// An entry without an id names no participant, so it earns no
	// outcome at all — reporting it with the default '200' would
	// fabricate a success the server never stated.
	const outcomes: ParticipantOutcome[] = []
	// HB-982: cap the response like every sibling parser — an
	// anomalous response must not grow the outcomes without bound.
	for (const entry of childrenNamed(node, 'participant').slice(0, MAX_PARTICIPANTS)) {
		const jid = participantIdOf(entry)
		if (!jid) {
			continue
		}

		outcomes.push({ jid, status: attrOf(entry, 'error') ?? '200' })
	}

	return outcomes
}

export class CommunitiesService implements DomainService {
	readonly name = 'communities'
	private readonly iq: IqClient

	constructor(
		private readonly port: SessionPort,
		private readonly bus?: TypedBus<ServiceEventMap>
	) {
		// A null port used to be stored verbatim and surface as a
		// raw TypeError on the first method call; refuse it at
		// construction with a structured error instead (mirrors the
		// group service guard).
		if (typeof port !== 'object' || port === null) {
			throw new KernelError('service/invalid-request', 'CommunitiesService requires a session port', {})
		}

		this.iq = new IqClient(port)
	}

	start(): void {}

	dispose(): void {}

	private communityQuery(jid: string, type: 'get' | 'set', children: BinaryNode[]): Promise<BinaryNode> {
		// Normalize at this choke point so every community method
		// addresses the wire the same way, and a non-string target
		// is refused before anything is sent.
		return this.iq.queryIq({ to: normalizeId(jid), xmlns: 'w:g2', type, children })
	}

	async communityMetadata(jid: string): Promise<CommunityMetadata> {
		assertNonEmptyString(jid, 'communityMetadata jid')
		const result = await this.communityQuery(jid, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }])
		const metadata = parseCommunityNode(childOf(result, 'community'))
		this.bus?.emit('groups.upsert', { groups: [metadata] })
		return metadata
	}

	async communityCreate(subject: string, body?: string): Promise<GroupMetadata> {
		assertNonEmptyString(subject, 'communityCreate subject')
		if (body !== undefined && typeof body !== 'string') {
			throw new KernelError('service/invalid-request', 'communityCreate body must be a string when present', {})
		}

		const result = await this.communityQuery(GROUP_SERVER_JID, 'set', [
			{
				tag: 'create',
				attrs: { subject },
				content: [
					{
						tag: 'description',
						attrs: { id: newDescriptionId() },
						content: [{ tag: 'body', attrs: {}, content: new TextEncoder().encode(body ?? '') }]
					},
					{ tag: 'parent', attrs: { default_membership_approval_mode: 'request_required' } },
					{ tag: 'allow_non_admin_sub_group_creation', attrs: {} },
					{ tag: 'create_general_chat', attrs: {} }
				]
			}
		])
		// HB-969: the create stanza was already sent and the
		// community may already exist on the server — returning
		// null would read as "not created" and invite a retry
		// that creates a second community. Throw with the
		// create's own facts and the recovery route instead
		// (mirrors the group create policy).
		let metadata: GroupMetadata
		try {
			metadata = parseGroupNode(childOf(result, 'group'))
		} catch (error) {
			throw new KernelError(
				'communities/invalid-response',
				'create community response carried no usable group node; the community may already exist on the server',
				{
					subject,
					recovery: 'fetchAllParticipating',
					parseError: error instanceof Error ? error.message : String(error)
				}
			)
		}

		this.bus?.emit('groups.upsert', { groups: [metadata] })
		return metadata
	}

	async communityCreateGroup(subject: string, participants: string[], parentCommunityJid: string): Promise<GroupMetadata> {
		assertNonEmptyString(subject, 'communityCreateGroup subject')
		assertParticipants(participants, 'communityCreateGroup')
		assertNonEmptyString(parentCommunityJid, 'communityCreateGroup parentCommunityJid')
		const result = await this.communityQuery(GROUP_SERVER_JID, 'set', [
			{
				tag: 'create',
				attrs: { subject, key: newKey() },
				content: [
					...participants.map((jid) => ({ tag: 'participant', attrs: { jid } }) as BinaryNode),
					// HB-968: the linked_parent child carries a group
					// id too — normalize it like the query target.
					{ tag: 'linked_parent', attrs: { jid: normalizeId(parentCommunityJid) } }
				]
			}
		])
		// HB-969: same policy as communityCreate — a malformed
		// success response must not read as "not created".
		let metadata: GroupMetadata
		try {
			metadata = parseGroupNode(childOf(result, 'group'))
		} catch (error) {
			throw new KernelError(
				'communities/invalid-response',
				'create community group response carried no usable group node; the group may already exist on the server',
				{
					subject,
					participants: [...participants],
					recovery: 'fetchAllParticipating',
					parseError: error instanceof Error ? error.message : String(error)
				}
			)
		}

		this.bus?.emit('groups.upsert', { groups: [metadata] })
		return metadata
	}

	async communityLinkGroup(groupJid: string, communityJid: string): Promise<void> {
		assertNonEmptyString(groupJid, 'communityLinkGroup groupJid')
		assertNonEmptyString(communityJid, 'communityLinkGroup communityJid')
		await this.communityQuery(communityJid, 'set', [
			{ tag: 'links', attrs: {}, content: [{ tag: 'link', attrs: { link_type: 'sub_group', jid: normalizeId(groupJid) } }] }
		])
	}

	async communityUnlinkGroup(groupJid: string, communityJid: string): Promise<void> {
		assertNonEmptyString(groupJid, 'communityUnlinkGroup groupJid')
		assertNonEmptyString(communityJid, 'communityUnlinkGroup communityJid')
		await this.communityQuery(communityJid, 'set', [
			{ tag: 'unlink', attrs: { unlink_type: 'sub_group', jid: normalizeId(groupJid) } }
		])
	}

	/**
	 * The group-metadata read the linked-groups flow needs first:
	 * the caller's jid may be a sub-group, and only its full group
	 * node names the linked parent community.
	 */
	private async fetchGroupMetadata(jid: string): Promise<GroupMetadata> {
		const result = await this.communityQuery(jid, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }])
		return parseGroupNode(childOf(result, 'group'))
	}

	async communityFetchLinkedGroups(jid: string): Promise<CommunityLinkedGroupsResult> {
		assertNonEmptyString(jid, 'communityFetchLinkedGroups jid')
		const groupMetadata = await this.fetchGroupMetadata(jid)
		const linkedParent = groupMetadata.linkedParent
		const communityJid = linkedParent ?? normalizeId(jid)
		const result = await this.communityQuery(communityJid, 'get', [{ tag: 'sub_groups', attrs: {} }])
		const subGroupsNode = childOf(result, 'sub_groups')
		if (!subGroupsNode) {
			throw new KernelError('communities/invalid-response', 'linked groups response carried no sub_groups node', {})
		}

		const linkedGroups: CommunityLinkedGroup[] = []
		for (const groupNode of childrenNamed(subGroupsNode, 'group').slice(0, MAX_COMMUNITIES)) {
			const rawId = attrOf(groupNode, 'id')
			if (!rawId) {
				continue
			}

			const entry: CommunityLinkedGroup = { id: normalizeId(rawId), subject: attrOf(groupNode, 'subject') ?? '' }
			// HB-964: parse strictly like the metadata parsers —
			// Number() with only a NaN guard surfaced Infinity,
			// negatives, fractions, hex and rounded unsafe values
			// as stated creation/size facts. A value that does not
			// parse strictly is omitted, never fabricated.
			const creation = strictNonNegativeInt(attrOf(groupNode, 'creation'))
			if (creation !== undefined) {
				entry.creation = creation
			}

			const owner = attrOf(groupNode, 'creator')
			if (owner !== undefined) {
				entry.owner = owner
			}

			const size = strictNonNegativeInt(attrOf(groupNode, 'size'))
			if (size !== undefined) {
				entry.size = size
			}

			linkedGroups.push(entry)
		}

		// HB-983: the group parser already answered whether the
		// caller's node is a community — use its answer instead
		// of deriving the opposite from the linked parent's
		// absence (a plain group has no linked parent either).
		return { communityJid, isCommunity: groupMetadata.isCommunity, linkedGroups }
	}

	async communityLeave(id: string): Promise<void> {
		assertNonEmptyString(id, 'communityLeave id')
		// HB-968: the <community id> child carries the caller's id
		// too — a bare id used to ride here verbatim while the
		// query target was normalized (mirrors the group leave).
		await this.communityQuery(GROUP_SERVER_JID, 'set', [
			{ tag: 'leave', attrs: {}, content: [{ tag: 'community', attrs: { id: normalizeId(id) } }] }
		])
	}

	async communityUpdateSubject(jid: string, subject: string): Promise<void> {
		assertNonEmptyString(jid, 'communityUpdateSubject jid')
		assertNonEmptyString(subject, 'communityUpdateSubject subject')
		await this.communityQuery(jid, 'set', [{ tag: 'subject', attrs: {}, content: new TextEncoder().encode(subject) }])
	}

	async communityRequestParticipantsList(jid: string): Promise<Record<string, string>[]> {
		assertNonEmptyString(jid, 'communityRequestParticipantsList jid')
		const result = await this.communityQuery(jid, 'get', [{ tag: 'membership_approval_requests', attrs: {} }])
		const node = childOf(result, 'membership_approval_requests')
		if (!node) {
			throw new KernelError('communities/invalid-response', 'approval requests response carried no membership_approval_requests node', {})
		}

		// The request entries are plain attribute records on the
		// wire; copy only string attributes into a fresh record so
		// the caller never receives the response node's own map.
		return childrenNamed(node, 'membership_approval_request')
			.slice(0, MAX_APPROVAL_REQUESTS)
			.map((entry) => {
				const record: Record<string, string> = {}
				for (const [name, value] of Object.entries(entry.attrs ?? {})) {
					if (typeof value === 'string') {
						record[name] = value
					}
				}

				return record
			})
	}

	async communityRequestParticipantsUpdate(
		jid: string,
		participants: string[],
		action: CommunityRequestAction
	): Promise<ParticipantOutcome[]> {
		assertNonEmptyString(jid, 'communityRequestParticipantsUpdate jid')
		assertParticipants(participants, 'communityRequestParticipantsUpdate')
		if (action !== 'approve' && action !== 'reject') {
			throw new KernelError('service/invalid-request', "communityRequestParticipantsUpdate action must be 'approve' or 'reject'", {})
		}

		const result = await this.communityQuery(jid, 'set', [
			{
				tag: 'membership_requests_action',
				attrs: {},
				content: [
					{
						tag: action,
						attrs: {},
						content: participants.map((participant) => ({ tag: 'participant', attrs: { jid: participant } }))
					}
				]
			}
		])
		const actionNode = childOf(childOf(result, 'membership_requests_action'), action)
		return parseParticipantOutcomes(actionNode, 'communityRequestParticipantsUpdate')
	}

	async communityParticipantsUpdate(jid: string, participants: string[], action: ParticipantAction): Promise<ParticipantOutcome[]> {
		assertNonEmptyString(jid, 'communityParticipantsUpdate jid')
		assertParticipants(participants, 'communityParticipantsUpdate')
		if (action !== 'add' && action !== 'remove' && action !== 'promote' && action !== 'demote') {
			throw new KernelError(
				'service/invalid-request',
				"communityParticipantsUpdate action must be 'add', 'remove', 'promote' or 'demote'",
				{}
			)
		}

		const result = await this.communityQuery(jid, 'set', [
			{
				tag: action,
				attrs: {},
				content: participants.map((participant) => ({ tag: 'participant', attrs: { jid: participant } }))
			}
		])
		return parseParticipantOutcomes(childOf(result, action), 'communityParticipantsUpdate')
	}

	async communityUpdateDescription(jid: string, description?: string): Promise<string> {
		assertNonEmptyString(jid, 'communityUpdateDescription jid')
		if (description !== undefined && typeof description !== 'string') {
			throw new KernelError('service/invalid-request', 'communityUpdateDescription description must be a string when present', {})
		}

		// The write carries the current description id as `prev`
		// when the server issued one, so it is read first.
		// HB-972: `prev` is optional on the wire — a failed read
		// degrades to a prev-less write instead of failing the
		// whole call before the write is ever tried (mirrors the
		// group updateDescription degrade).
		let prev: string | undefined
		try {
			const current = await this.communityMetadata(jid)
			prev = current.descriptionId
		} catch {
			prev = undefined
		}
		const id = newDescriptionId()
		if (description) {
			await this.communityQuery(jid, 'set', [
				{
					tag: 'description',
					attrs: { id, ...(prev ? { prev } : {}) },
					content: [{ tag: 'body', attrs: {}, content: new TextEncoder().encode(description) }]
				}
			])
		} else {
			// The delete form carries no body child at all — an
			// empty body would read as setting an empty description.
			await this.communityQuery(jid, 'set', [
				{ tag: 'description', attrs: { id, delete: 'true', ...(prev ? { prev } : {}) } }
			])
		}

		return id
	}

	async communityInviteCode(jid: string): Promise<string> {
		assertNonEmptyString(jid, 'communityInviteCode jid')
		const result = await this.communityQuery(jid, 'get', [{ tag: 'invite', attrs: {} }])
		const code = attrOf(childOf(result, 'invite'), 'code')
		if (!code) {
			throw new KernelError('communities/invalid-response', 'invite response carried no code', {})
		}

		return code
	}

	async communityRevokeInvite(jid: string): Promise<string> {
		assertNonEmptyString(jid, 'communityRevokeInvite jid')
		const result = await this.communityQuery(jid, 'set', [{ tag: 'invite', attrs: {} }])
		const code = attrOf(childOf(result, 'invite'), 'code')
		if (!code) {
			throw new KernelError('communities/invalid-response', 'revoke invite response carried no code', {})
		}

		return code
	}

	async communityAcceptInvite(code: string): Promise<string> {
		assertNonEmptyString(code, 'communityAcceptInvite code')
		const result = await this.communityQuery(GROUP_SERVER_JID, 'set', [{ tag: 'invite', attrs: { code } }])
		const joined = attrOf(childOf(result, 'community'), 'jid')
		if (!joined) {
			// HB-979: the invite was already consumed by the query
			// above, so on the server this account has joined — a
			// bare parse error would leave the host unable to name
			// the community it now belongs to. The error carries
			// the spent invite code and the recovery route instead
			// of empty context (mirrors the group acceptInvite).
			throw new KernelError(
				'communities/invalid-response',
				'accept invite response carried no community jid; the join may already have taken effect on the server',
				{ inviteCode: code, recovery: 'communityFetchAllParticipating' }
			)
		}

		return joined
	}

	async communityRevokeInviteV4(communityJid: string, invitedJid: string): Promise<true> {
		assertNonEmptyString(communityJid, 'communityRevokeInviteV4 communityJid')
		assertNonEmptyString(invitedJid, 'communityRevokeInviteV4 invitedJid')
		await this.communityQuery(communityJid, 'set', [
			{ tag: 'revoke', attrs: {}, content: [{ tag: 'participant', attrs: { jid: invitedJid } }] }
		])
		return true
	}

	async communityAcceptInviteV4(key: CommunityInviteKeyInput, inviteMessage: CommunityInviteMessageInput): Promise<string> {
		if (typeof key !== 'object' || key === null) {
			throw new KernelError('service/invalid-request', 'communityAcceptInviteV4 requires an invite message key', {})
		}

		assertNonEmptyString(key.chat, 'communityAcceptInviteV4 key.chat')
		if (typeof inviteMessage !== 'object' || inviteMessage === null) {
			throw new KernelError('service/invalid-request', 'communityAcceptInviteV4 requires an invite message', {})
		}

		assertNonEmptyString(inviteMessage.groupJid, 'communityAcceptInviteV4 inviteMessage.groupJid')
		assertNonEmptyString(inviteMessage.inviteCode, 'communityAcceptInviteV4 inviteMessage.inviteCode')
		if (
			inviteMessage.inviteExpiration !== undefined &&
			(typeof inviteMessage.inviteExpiration !== 'number' || !Number.isFinite(inviteMessage.inviteExpiration))
		) {
			throw new KernelError('service/invalid-request', 'communityAcceptInviteV4 inviteExpiration must be a finite number when present', {})
		}

		const result = await this.communityQuery(inviteMessage.groupJid, 'set', [
			{
				tag: 'accept',
				attrs: {
					code: inviteMessage.inviteCode,
					...(inviteMessage.inviteExpiration ? { expiration: String(inviteMessage.inviteExpiration) } : {}),
					admin: key.chat
				}
			}
		])
		const from = attrOf(result, 'from')
		if (!from) {
			throw new KernelError('communities/invalid-response', 'accept invite response carried no sender jid', {})
		}

		return from
	}

	async communityGetInviteInfo(code: string): Promise<CommunityMetadata> {
		assertNonEmptyString(code, 'communityGetInviteInfo code')
		const result = await this.communityQuery(GROUP_SERVER_JID, 'get', [{ tag: 'invite', attrs: { code } }])
		return parseCommunityNode(childOf(result, 'community'))
	}

	async communityToggleEphemeral(jid: string, expiration: number): Promise<void> {
		assertNonEmptyString(jid, 'communityToggleEphemeral jid')
		// An invalid duration must not collapse to 0, which would
		// silently DISABLE disappearing messages; refuse it at the
		// boundary instead (mirrors the group guard).
		if (typeof expiration !== 'number' || !Number.isSafeInteger(expiration) || expiration < 0 || expiration > MAX_EPHEMERAL_DURATION_SECONDS) {
			throw new KernelError(
				'service/invalid-request',
				`communityToggleEphemeral expiration must be a safe integer between 0 and ${MAX_EPHEMERAL_DURATION_SECONDS}`,
				{}
			)
		}

		const child: BinaryNode =
			expiration > 0 ? { tag: 'ephemeral', attrs: { expiration: String(expiration) } } : { tag: 'not_ephemeral', attrs: {} }
		await this.communityQuery(jid, 'set', [child])
	}

	async communitySettingUpdate(jid: string, setting: CommunitySetting): Promise<void> {
		assertNonEmptyString(jid, 'communitySettingUpdate jid')
		if (setting !== 'announcement' && setting !== 'not_announcement' && setting !== 'locked' && setting !== 'unlocked') {
			throw new KernelError(
				'service/invalid-request',
				"communitySettingUpdate setting must be 'announcement', 'not_announcement', 'locked' or 'unlocked'",
				{}
			)
		}

		await this.communityQuery(jid, 'set', [{ tag: setting, attrs: {} }])
	}

	async communityMemberAddMode(jid: string, mode: CommunityMemberAddMode): Promise<void> {
		assertNonEmptyString(jid, 'communityMemberAddMode jid')
		if (mode !== 'admin_add' && mode !== 'all_member_add') {
			throw new KernelError('service/invalid-request', "communityMemberAddMode mode must be 'admin_add' or 'all_member_add'", {})
		}

		await this.communityQuery(jid, 'set', [{ tag: 'member_add_mode', attrs: {}, content: mode }])
	}

	async communityJoinApprovalMode(jid: string, mode: CommunityJoinApprovalState): Promise<void> {
		assertNonEmptyString(jid, 'communityJoinApprovalMode jid')
		if (mode !== 'on' && mode !== 'off') {
			throw new KernelError('service/invalid-request', "communityJoinApprovalMode mode must be 'on' or 'off'", {})
		}

		await this.communityQuery(jid, 'set', [
			{
				tag: 'membership_approval_mode',
				attrs: {},
				// The community form names its child community_join;
				// the group form's group_join tag is not accepted here.
				content: [{ tag: 'community_join', attrs: { state: mode } }]
			}
		])
	}

	async communityFetchAllParticipating(): Promise<Record<string, CommunityMetadata>> {
		const result = await this.communityQuery(GROUP_SERVER_JID, 'get', [
			{
				tag: 'participating',
				attrs: {},
				content: [
					{ tag: 'participants', attrs: {} },
					{ tag: 'description', attrs: {} }
				]
			}
		])
		const communitiesNode = childOf(result, 'communities')
		if (!communitiesNode) {
			throw new KernelError('communities/invalid-response', 'participating response carried no communities node', {})
		}

		const data: Record<string, CommunityMetadata> = {}
		for (const communityNode of childrenNamed(communitiesNode, 'community').slice(0, MAX_COMMUNITIES)) {
			try {
				const metadata = parseCommunityNode(communityNode)
				data[metadata.id] = metadata
			} catch {
				// One malformed community node must not kill the whole fetch.
				continue
			}
		}

		this.bus?.emit('groups.update', { groups: Object.values(data) })
		return data
	}
}
