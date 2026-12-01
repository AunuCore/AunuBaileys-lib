// Chat domain service: per-chat modifications ride the app-state
// patcher, so every method here is keys-gated by construction — without
// app-state keys the patcher throws 'service/requires-app-state-keys'
// and nothing is fabricated.
//
// Direct-chat theme: the only published wire shape for this feature
// rides the message relay pipeline as a protocol message (a theme
// setting payload), which the SessionPort contract does not expose —
// this layer has no relay. The three theme methods therefore throw
// 'service/unsupported' with the recorded reason; that is a debt, not
// a silent stub.

import type { TypedBus } from '../bus/bus.js'
import type { SessionPort } from '../client/client.js'
import { KernelError } from '../kernel/errors.js'
import { ProtoWriter } from '../kernel/session/proto.js'
import { AppStatePatcher, SYNC_ACTION_FIELD, boolAction, type AppStatePatchSpec } from './appstate.js'
import type { ServiceEventMap } from './events-config.js'
import type { DomainService } from './host.js'
import { unsupportedError } from './iq.js'

export interface ChatModification {
	archive?: boolean
	pin?: boolean
	/** Mute end timestamp in seconds, or null to unmute. */
	mute?: number | null
	markRead?: boolean
	delete?: boolean
	clear?: boolean
	star?: { messageId: string; fromMe?: boolean; starred: boolean }
}

const textEncoder = new TextEncoder()

/** One favorites patch carries at most this many chat entries. */
const MAX_FAVORITES_PER_PATCH = 256

export class ChatsService implements DomainService {
	readonly name = 'chats'
	private readonly patcher: AppStatePatcher

	constructor(
		port: SessionPort,
		private readonly bus?: TypedBus<ServiceEventMap>,
		patcher?: AppStatePatcher
	) {
		this.patcher = patcher ?? new AppStatePatcher(port)
	}

	start(): void {}
	dispose(): void {}

	private async apply(spec: AppStatePatchSpec): Promise<void> {
		await this.patcher.applyPatch(spec)
	}

	/** Apply one chat modification: every key present is applied, in the order below. */
	async chatModify(jid: string, mod: ChatModification): Promise<void> {
		if (!mod || typeof mod !== 'object') {
			throw new KernelError('service/invalid-request', 'chatModify requires a modification object', {})
		}

		// A modification object may carry several keys at once; each one
		// is its own app-state patch and its own event, applied in a
		// fixed order. Returning after the first key would silently drop
		// the rest while the call resolves as a full success.
		let applied = false
		if ('archive' in mod) {
			await this.apply({
				collection: 'regular_low',
				index: ['archive', jid],
				apiVersion: 3,
				operation: 'SET',
				actionField: SYNC_ACTION_FIELD.archive,
				actionInner: boolAction(!!mod.archive)
			})
			this.bus?.emit('chats.update', { chats: [{ id: jid, archived: !!mod.archive }] })
			applied = true
		}

		if ('pin' in mod) {
			await this.apply({
				collection: 'regular_low',
				index: ['pin_v1', jid],
				apiVersion: 5,
				operation: 'SET',
				actionField: SYNC_ACTION_FIELD.pin,
				actionInner: boolAction(!!mod.pin)
			})
			this.bus?.emit('chats.update', { chats: [{ id: jid, pinned: !!mod.pin }] })
			applied = true
		}

		if ('mute' in mod) {
			// HB-707 (+ add. 1) / HB-673: mute is null (unmute) or a
			// positive safe-integer end timestamp. Anything else —
			// 0, NaN, non-finite, fractional, or a wrong-typed truthy
			// value the proto writer would silently coerce — used to
			// encode as mute-ON with no end while the event reported
			// the raw value; refuse it at the boundary instead.
			const mute = mod.mute
			if (mute !== null && mute !== undefined && (typeof mute !== 'number' || !Number.isSafeInteger(mute) || mute <= 0)) {
				throw new KernelError(
					'service/invalid-request',
					'chatModify mute must be null (unmute) or a positive safe-integer end timestamp in seconds',
					{}
				)
			}

			const writer = new ProtoWriter().boolField(1, mute !== null && mute !== undefined)
			if (mute) {
				writer.varintField(2, mute)
			}

			await this.apply({
				collection: 'regular_high',
				index: ['mute', jid],
				apiVersion: 2,
				operation: 'SET',
				actionField: SYNC_ACTION_FIELD.mute,
				actionInner: writer.finish()
			})
			this.bus?.emit('chats.update', { chats: [{ id: jid, muteEnd: mute ?? null }] })
			applied = true
		}

		if ('markRead' in mod) {
			await this.apply({
				collection: 'regular_low',
				index: ['markChatAsRead', jid],
				apiVersion: 3,
				operation: 'SET',
				actionField: SYNC_ACTION_FIELD.markRead,
				actionInner: boolAction(!!mod.markRead)
			})
			this.bus?.emit('chats.update', { chats: [{ id: jid, markRead: !!mod.markRead }] })
			applied = true
		}

		if ('delete' in mod && mod.delete) {
			await this.apply({
				collection: 'regular_high',
				index: ['deleteChat', jid, '1'],
				apiVersion: 6,
				operation: 'SET',
				actionField: SYNC_ACTION_FIELD.deleteChat,
				actionInner: new Uint8Array(0)
			})
			// The deleteChat patch is the recorded wire path for a chat
			// leaving the list: announce it as a deletion, not an update.
			this.bus?.emit('chats.delete', { ids: [jid] })
			applied = true
		}

		if ('clear' in mod && mod.clear) {
			await this.apply({
				collection: 'regular_high',
				index: ['clearChat', jid, '1', '0'],
				apiVersion: 6,
				operation: 'SET',
				actionField: SYNC_ACTION_FIELD.clearChat,
				actionInner: new Uint8Array(0)
			})
			this.bus?.emit('chats.update', { chats: [{ id: jid, cleared: true }] })
			applied = true
		}

		if ('star' in mod && mod.star) {
			await this.apply({
				collection: 'regular_low',
				index: ['star', jid, mod.star.messageId, mod.star.fromMe ? '1' : '0', '0'],
				apiVersion: 2,
				operation: 'SET',
				actionField: SYNC_ACTION_FIELD.star,
				actionInner: boolAction(mod.star.starred)
			})
			this.bus?.emit('chats.update', { chats: [{ id: jid }] })
			applied = true
		}

		if (!applied) {
			throw new KernelError('service/invalid-request', 'chatModify received no recognised modification', {})
		}
	}

	async archiveChat(jid: string, archived: boolean): Promise<void> {
		return this.chatModify(jid, { archive: archived })
	}

	async pinChat(jid: string, pinned: boolean): Promise<void> {
		return this.chatModify(jid, { pin: pinned })
	}

	async muteChat(jid: string, muteEndTimestampSeconds: number | null): Promise<void> {
		return this.chatModify(jid, { mute: muteEndTimestampSeconds })
	}

	async markChatRead(jid: string, read = true): Promise<void> {
		return this.chatModify(jid, { markRead: read })
	}

	async deleteChat(jid: string): Promise<void> {
		return this.chatModify(jid, { delete: true })
	}

	async clearChat(jid: string): Promise<void> {
		return this.chatModify(jid, { clear: true })
	}

	async starMessage(jid: string, messageId: string, starred: boolean, fromMe = false): Promise<void> {
		return this.chatModify(jid, { star: { messageId, starred, fromMe } })
	}

	/**
	 * Favorites: one patch against the 'favorites' index of the
	 * 'regular_low' collection (apiVersion 5). The action is
	 * SyncActionValue field 56, a repeated list of favorite entries
	 * whose field 1 is the chat id; adding uses a SET mutation and
	 * removing a REMOVE mutation.
	 */
	async addToFavorites(jids: string[]): Promise<void> {
		return this.favoritesPatch(jids, 'SET')
	}

	async removeFromFavorites(jids: string[]): Promise<void> {
		return this.favoritesPatch(jids, 'REMOVE')
	}

	private async favoritesPatch(jids: string[], operation: 'SET' | 'REMOVE'): Promise<void> {
		if (!Array.isArray(jids) || jids.length === 0) {
			throw new KernelError('service/invalid-request', 'favorites requires at least one chat id', {})
		}

		// One patch carries at most 256 entries: send a larger set as
		// successive patches and emit one update per batch that actually
		// reached the server, so the event never claims chats the wire
		// never saw. A later batch that fails rejects with the earlier
		// batches already emitted — partial success stays observable.
		for (let offset = 0; offset < jids.length; offset += MAX_FAVORITES_PER_PATCH) {
			const batch = jids.slice(offset, offset + MAX_FAVORITES_PER_PATCH)
			const writer = new ProtoWriter()
			for (const jid of batch) {
				const favorite = new ProtoWriter().stringField(1, jid).finish()
				writer.bytesField(1, favorite)
			}

			await this.apply({
				collection: 'regular_low',
				index: ['favorites'],
				apiVersion: 5,
				operation,
				actionField: SYNC_ACTION_FIELD.favorites,
				actionInner: writer.finish()
			})
			this.bus?.emit('chats.update', { chats: batch.map((id) => ({ id })) })
		}
	}

	// ---- direct-chat theme (unsupported: see the file header) ---------------

	async setDirectChatWallpaper(jid: string, imageBytes?: Uint8Array): Promise<never> {
		void jid
		void imageBytes
		throw unsupportedError('chats', 'setDirectChatWallpaper', 'direct-chat theme wire shape unverified')
	}

	async resetDirectChatWallpaper(jid: string): Promise<never> {
		void jid
		throw unsupportedError('chats', 'resetDirectChatWallpaper', 'direct-chat theme wire shape unverified')
	}

	async setDirectChatColorScheme(jid: string, scheme: string): Promise<never> {
		void jid
		void scheme
		throw unsupportedError('chats', 'setDirectChatColorScheme', 'direct-chat theme wire shape unverified')
	}

	/** Exposed for tests and hosts that need the encoded index bytes. */
	static encodeIndex(index: string[]): Uint8Array {
		return textEncoder.encode(JSON.stringify(index))
	}
}
