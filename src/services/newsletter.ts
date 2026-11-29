// Newsletter (channel) domain service.
//
// Most channel operations ride the Mex transport with recorded query
// ids and data paths (wire facts); reactions and message fetches are
// plain stanzas in the 'newsletter' namespace. Metadata answers arrive
// in one of two shapes — the create shape (name/description nested
// under thread_metadata) or a flat shape — and both are normalised
// here; a payload matching neither is a structured error.

import type { TypedBus } from '../bus/bus.js'
import type { SessionPort } from '../client/client.js'
import { KernelError } from '../kernel/errors.js'
import type { ServiceEventMap } from './events-config.js'
import type { DomainService } from './host.js'
import { IqClient, assertIqOk, attrOf, childOf, childrenNamed, sanitizeInt, sanitizeLimit } from './iq.js'

/** Recorded Mex query ids for the channel operations (wire facts). */
const QUERY_IDS = {
	create: '8823471724422422',
	updateMetadata: '24250201037901610',
	metadata: '6563316087068696',
	subscribers: '9783111038412085',
	follow: '24404358912487870',
	unfollow: '9767147403369991',
	mute: '29766401636284406',
	unmute: '9864994326891137',
	delete: '30062808666639665'
} as const

/** Recorded Mex data paths for the channel operations (wire facts). */
const DATA_PATHS = {
	create: 'xwa2_newsletter_create',
	update: 'xwa2_newsletter_update',
	metadata: 'xwa2_newsletter',
	subscribers: 'xwa2_newsletter_subscribers',
	follow: 'xwa2_newsletter_join_v2',
	unfollow: 'xwa2_newsletter_leave_v2',
	mute: 'xwa2_newsletter_mute_v2',
	unmute: 'xwa2_newsletter_unmute_v2',
	delete: 'xwa2_newsletter_delete_v2'
} as const

export interface NewsletterMetadata {
	id: string
	name: string
	description?: string
	invite?: string
	creationTime?: number
	subscribers?: number
	pictureDirectPath?: string
	pictureId?: string
	verification?: string
	muteState?: string
}

export interface NewsletterMessageRef {
	serverId?: string
	id?: string
	type?: string
}

const isRecord = (value: unknown): value is Record<string, unknown> => {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const stringField = (record: Record<string, unknown>, key: string): string | undefined => {
	const value = record[key]
	return typeof value === 'string' && value.length > 0 ? value : undefined
}

const nestedText = (record: Record<string, unknown>, key: string): string | undefined => {
	const nested = record[key]
	if (isRecord(nested)) {
		return stringField(nested, 'text')
	}

	return typeof nested === 'string' ? nested : undefined
}

export const parseNewsletterMetadata = (raw: unknown): NewsletterMetadata => {
	if (!isRecord(raw)) {
		throw new KernelError('service/invalid-response', 'newsletter metadata payload was not an object', {})
	}

	const thread = isRecord(raw.thread_metadata) ? raw.thread_metadata : undefined
	const viewer = isRecord(raw.viewer_metadata) ? raw.viewer_metadata : undefined
	const id = stringField(raw, 'id') ?? (thread ? stringField(raw, 'id') : undefined)
	if (!id) {
		throw new KernelError('service/invalid-response', 'newsletter metadata payload carried no id', {})
	}

	const picture = thread && isRecord(thread.picture) ? thread.picture : isRecord(raw.picture) ? raw.picture : undefined
	const subscribersRaw = thread ? thread.subscribers_count : raw.subscribers
	const creationRaw = thread ? thread.creation_time : raw.creation_time
	const metadata: NewsletterMetadata = {
		id,
		name: (thread ? nestedText(thread, 'name') : stringField(raw, 'name')) ?? ''
	}
	const description = thread ? nestedText(thread, 'description') : stringField(raw, 'description')
	if (description !== undefined) {
		metadata.description = description
	}

	const invite = thread ? stringField(thread, 'invite') : stringField(raw, 'invite')
	if (invite !== undefined) {
		metadata.invite = invite
	}

	if (creationRaw !== undefined) {
		metadata.creationTime = sanitizeInt(creationRaw, 0)
	}

	if (subscribersRaw !== undefined) {
		metadata.subscribers = sanitizeInt(subscribersRaw, 0)
	}

	if (picture) {
		const directPath = stringField(picture, 'direct_path') ?? stringField(picture, 'directPath')
		if (directPath !== undefined) {
			metadata.pictureDirectPath = directPath
		}

		const pictureId = stringField(picture, 'id')
		if (pictureId !== undefined) {
			metadata.pictureId = pictureId
		}
	}

	const verification = thread ? stringField(thread, 'verification') : stringField(raw, 'verification')
	if (verification !== undefined) {
		metadata.verification = verification
	}

	const muteState = viewer ? stringField(viewer, 'mute') : stringField(raw, 'mute_state')
	if (muteState !== undefined) {
		metadata.muteState = muteState
	}

	return metadata
}

export class NewsletterService implements DomainService {
	readonly name = 'newsletter'
	private readonly iq: IqClient

	constructor(
		private readonly port: SessionPort,
		private readonly bus?: TypedBus<ServiceEventMap>
	) {
		this.iq = new IqClient(port)
	}

	start(): void {}
	dispose(): void {}

	async getNewsletterMetadata(jid: string): Promise<NewsletterMetadata> {
		const raw = await this.iq.queryMex<unknown>(
			{
				fetch_creation_time: true,
				fetch_full_image: true,
				fetch_viewer_metadata: true,
				input: { key: jid, type: 'JID' }
			},
			QUERY_IDS.metadata,
			DATA_PATHS.metadata
		)
		return parseNewsletterMetadata(raw)
	}

	async createNewsletter(name: string, description?: string): Promise<NewsletterMetadata> {
		const raw = await this.iq.queryMex<unknown>(
			{ input: { name, description: description ?? null } },
			QUERY_IDS.create,
			DATA_PATHS.create
		)
		const metadata = parseNewsletterMetadata(raw)
		this.bus?.emit('newsletter.status', { jid: metadata.id, status: 'created' })
		return metadata
	}

	async deleteNewsletter(jid: string): Promise<void> {
		await this.iq.queryMex({ newsletter_id: jid }, QUERY_IDS.delete, DATA_PATHS.delete)
		this.bus?.emit('newsletter.status', { jid, status: 'deleted' })
	}

	private async updateNewsletter(jid: string, updates: Record<string, unknown>): Promise<void> {
		await this.iq.queryMex(
			{ newsletter_id: jid, updates: { ...updates, settings: null } },
			QUERY_IDS.updateMetadata,
			DATA_PATHS.update
		)
		// Picture updates carry base64 image bytes on the wire; the
		// event reports that the picture changed, never the bytes.
		const settings: Record<string, unknown> = { ...updates }
		if ('picture' in settings) {
			settings['picture'] = typeof settings['picture'] === 'string' && settings['picture'].length === 0 ? 'removed' : 'updated'
		}

		this.bus?.emit('newsletter-settings.update', { jid, settings })
	}

	async updateNewsletterName(jid: string, name: string): Promise<void> {
		return this.updateNewsletter(jid, { name })
	}

	async updateNewsletterDescription(jid: string, description: string): Promise<void> {
		return this.updateNewsletter(jid, { description })
	}

	/** Picture updates carry the image bytes base64-encoded (wire fact). */
	async updateNewsletterPicture(jid: string, imageBytes: Uint8Array): Promise<void> {
		if (!(imageBytes instanceof Uint8Array) || imageBytes.length === 0) {
			throw new KernelError('service/invalid-request', 'updateNewsletterPicture requires non-empty image bytes', {})
		}

		return this.updateNewsletter(jid, { picture: Buffer.from(imageBytes).toString('base64') })
	}

	async removeNewsletterPicture(jid: string): Promise<void> {
		return this.updateNewsletter(jid, { picture: '' })
	}

	async followNewsletter(jid: string): Promise<void> {
		await this.iq.queryMex({ newsletter_id: jid }, QUERY_IDS.follow, DATA_PATHS.follow)
		this.bus?.emit('newsletter-participants.update', { jid, action: 'follow' })
	}

	async unfollowNewsletter(jid: string): Promise<void> {
		await this.iq.queryMex({ newsletter_id: jid }, QUERY_IDS.unfollow, DATA_PATHS.unfollow)
		this.bus?.emit('newsletter-participants.update', { jid, action: 'unfollow' })
	}

	async muteNewsletter(jid: string): Promise<void> {
		await this.iq.queryMex({ newsletter_id: jid }, QUERY_IDS.mute, DATA_PATHS.mute)
	}

	async unmuteNewsletter(jid: string): Promise<void> {
		await this.iq.queryMex({ newsletter_id: jid }, QUERY_IDS.unmute, DATA_PATHS.unmute)
	}

	async reactToMessage(jid: string, messageId: string, reaction?: string): Promise<void> {
		const result = await this.port.query({
			tag: 'message',
			attrs: {
				to: jid,
				type: 'reaction',
				server_id: messageId,
				...(reaction ? {} : { edit: '7' })
			},
			content: [{ tag: 'reaction', attrs: reaction ? { code: reaction } : {} }]
		})
		// The reaction is a <message> stanza, not an iq, so the iq
		// shape check does not apply — but the server's error reply
		// must not be mistaken for success. assertIqOk is the same
		// error validation without demanding an iq tag.
		assertIqOk(result, 'newsletter:reaction')
		this.bus?.emit('newsletter.reaction', {
			jid,
			messageId,
			...(reaction ? { reaction } : {})
		})
	}

	async fetchMessages(jid: string, count: number): Promise<NewsletterMessageRef[]> {
		const result = await this.iq.queryIq({
			to: jid,
			xmlns: 'newsletter',
			type: 'get',
			child: { tag: 'message_updates', attrs: { count: String(sanitizeLimit(count, 50, 500)) } }
		})
		const updates = childOf(result, 'message_updates')
		if (!updates) {
			throw new KernelError('service/invalid-response', 'newsletter fetch response carried no message_updates node', {})
		}

		const refs = childrenNamed(updates, 'message').map((entry) => {
			const ref: NewsletterMessageRef = {}
			const serverId = attrOf(entry, 'server_id')
			if (serverId !== undefined) {
				ref.serverId = serverId
			}

			const id = attrOf(entry, 'id')
			if (id !== undefined) {
				ref.id = id
			}

			const type = attrOf(entry, 'type')
			if (type !== undefined) {
				ref.type = type
			}

			return ref
		})
		this.bus?.emit('newsletter.view', { jid, count: refs.length })
		return refs
	}

	async getSubscribers(jid: string): Promise<{ subscribers: number }> {
		const raw = await this.iq.queryMex<unknown>({ newsletter_id: jid }, QUERY_IDS.subscribers, DATA_PATHS.subscribers)
		if (!isRecord(raw) || raw.subscribers === undefined) {
			throw new KernelError('service/invalid-response', 'newsletter subscribers payload carried no count', {})
		}

		return { subscribers: sanitizeInt(raw.subscribers, 0) }
	}
}
