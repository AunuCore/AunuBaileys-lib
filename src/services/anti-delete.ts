// Anti-delete watcher (D-1487-E) — LOCAL surface.
//
// Recorded facts this module implements (spec fragment
// spec/catalog-fragments/p2-runtime.md, entry E, written before this
// code; sourced from the recorded surface description):
// - the surface is a watcher: onMessageDeleted(handler) returns a
//   handle with stop();
// - the handler receives { chat, deletedBy, message }, where message
//   is the locally retained copy of the deleted message;
// - only messages the watcher saw while it was running can be
//   restored;
// - the recorded defaults are 2,000 retained messages and 6 hours.
//
// The watcher rides the tree's own receive pipeline: it chains
// MessagesService.onContent (the same hook PollManager uses), retains
// a copy of every committed message, and reads deletions from the
// parsed `delete` content the pipeline already surfaces. Restoring
// (re-sending) a retained message is the handler's decision, made
// through the caller's own send path — this module sends nothing.
//
// All state lives in the watcher instance (no module singleton). The
// retention store is a BoundedMap with the recorded cap and TTL, so
// eviction and expiry follow the tree's bounded-collection policy.
// stop() restores the previous onContent hook and clears the store.

import { KernelError } from '../kernel/errors.js'
import { BoundedMap } from '../store/bounded-map.js'
import type { MessagesService, StoredMessage } from './messages.js'
import type { ContentInput, DeleteInput, ParsedMessage } from './message-proto.js'

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`runtime/${code}`, message, context)
}

/** Recorded default retention: 2,000 messages. */
export const ANTI_DELETE_DEFAULT_MAX_MESSAGES = 2_000
/** Recorded default retention: 6 hours. */
export const ANTI_DELETE_DEFAULT_TTL_MS = 6 * 60 * 60 * 1_000

export interface DeletedMessageInfo {
	/** Chat the deleted message belonged to. */
	chat: string
	/** JID of the sender of the delete (the deleter), as committed by the pipeline. */
	deletedBy: string
	/** The retained copy, or undefined when the message was never seen, expired, or was evicted. */
	message?: StoredMessage
}

export type AntiDeleteHandler = (info: DeletedMessageInfo) => void | Promise<void>

export interface AntiDeleteOptions {
	/** Retention cap; sanitised to a positive safe integer. Default 2,000 (recorded). */
	maxMessages?: number
	/** Retention TTL in milliseconds; sanitised to a positive finite value. Default 6 hours (recorded). */
	ttlMs?: number
	/** Clock override for tests. */
	now?: () => number
}

const sanitizePositive = (value: unknown, fallback: number, what: string): number => {
	if (value === undefined) {
		return fallback
	}

	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
		fail('anti-delete-invalid-options', `${what} must be a positive finite number`, { [what]: String(value) })
	}

	return Math.floor(value as number)
}

const storeKey = (chat: string, id: string): string => `${chat}\u0000${id}`

// Each watcher tags its own wrapper with a back-reference to itself so
// stop() can recognise (and skip over) wrappers whose watcher already
// stopped — see the chain walk in stop(). A pure symbol constant, not
// shared state: the tag lives on each watcher's own function object.
const HOOK_OWNER: unique symbol = Symbol('anti-delete-hook-owner')

type ContentHook = NonNullable<MessagesService['onContent']>
type OwnedHook = ContentHook & { [HOOK_OWNER]?: AntiDeleteWatcher }

/**
 * Watch a MessagesService for deletions and report them with the
 * retained copy of the deleted message. Construction starts the
 * watch; stop() ends it and releases everything.
 */
export class AntiDeleteWatcher {
	/** Handler failures observed (isolated, counted — never thrown into the pipeline). */
	handlerErrorCount = 0

	private readonly store: BoundedMap<string, StoredMessage>
	private readonly handler: AntiDeleteHandler
	private readonly previous: MessagesService['onContent']
	private readonly hook: NonNullable<MessagesService['onContent']>
	private readonly messages: MessagesService
	private stopped = false

	constructor(messages: MessagesService, handler: AntiDeleteHandler, options: AntiDeleteOptions = {}) {
		if (!messages || typeof messages !== 'object') {
			fail('anti-delete-invalid-options', 'AntiDeleteWatcher requires a MessagesService')
		}

		if (typeof handler !== 'function') {
			fail('anti-delete-invalid-options', 'AntiDeleteWatcher requires a handler function')
		}

		// HB-833: the options argument is validated like the
		// messages service and handler — null used to throw a raw
		// TypeError reading .maxMessages below (the default only
		// covers undefined).
		if (!options || typeof options !== 'object') {
			fail('anti-delete-invalid-options', 'AntiDeleteWatcher options must be an object when present')
		}

		this.messages = messages
		this.handler = handler
		this.store = new BoundedMap<string, StoredMessage>({
			maxEntries: sanitizePositive(options.maxMessages, ANTI_DELETE_DEFAULT_MAX_MESSAGES, 'maxMessages'),
			ttlMs: sanitizePositive(options.ttlMs, ANTI_DELETE_DEFAULT_TTL_MS, 'ttlMs'),
			...(options.now !== undefined ? { now: options.now } : {})
		})
		this.previous = messages.onContent
		const previous = this.previous
		const hook: OwnedHook = (info) => {
			previous?.(info)
			this.handleContent(info)
		}
		hook[HOOK_OWNER] = this
		this.hook = hook
		messages.onContent = this.hook
	}

	/** Number of messages currently retained. */
	get size(): number {
		return this.store.size
	}

	/** The retained copy of one message, if the watcher saw and still holds it. */
	retained(chat: string, id: string): StoredMessage | undefined {
		if (typeof chat !== 'string' || typeof id !== 'string') {
			return undefined
		}

		return this.store.get(storeKey(chat, id))
	}

	/** Stop watching: restore the previous content hook and clear the retention store. Idempotent. */
	stop(): void {
		if (this.stopped) {
			return
		}

		this.stopped = true
		// Restore the previous hook ONLY when the current hook is
		// still this watcher's own wrapper (HB-744): when a later
		// watcher (or PollManager) chained on top of this one, the
		// current hook is theirs — restoring `previous` here would
		// detach the still-active chain above. Leaving the chain in
		// place is safe: this watcher's wrapper stays inert because
		// handleContent checks `stopped` first.
		if (this.messages.onContent === this.hook) {
			// Collapse the chain past any watchers that already
			// stopped out of order: their wrappers are inert, and
			// restoring one would leave a dead wrapper installed as
			// the hook after every watcher has stopped. The walk
			// ends at the first live wrapper, a foreign hook (e.g.
			// PollManager's, which carries no owner tag), or
			// undefined — the empty hook.
			let restored = this.previous
			while (restored !== undefined) {
				const owner = (restored as OwnedHook)[HOOK_OWNER]
				if (owner === undefined || !owner.stopped) {
					break
				}

				restored = owner.previous
			}

			this.messages.onContent = restored
		}

		this.store.clear()
	}

	private handleContent(info: { message: StoredMessage; parsed: ParsedMessage }): void {
		if (this.stopped) {
			return
		}

		const content = info.parsed.content as Record<string, unknown>
		if ('delete' in content) {
			const deletion = (content as { delete: DeleteInput }).delete
			const key = deletion?.key
			if (!key || typeof key.chat !== 'string' || typeof key.id !== 'string') {
				return
			}

			const retainedMessage = this.store.get(storeKey(key.chat, key.id))
			const payload: DeletedMessageInfo = {
				chat: key.chat,
				deletedBy: info.message.from,
				...(retainedMessage !== undefined ? { message: retainedMessage } : {})
			}
			try {
				const result = this.handler(payload)
				if (result && typeof (result as Promise<void>).catch === 'function') {
					;(result as Promise<void>).catch(() => {
						this.handlerErrorCount += 1
					})
				}
			} catch {
				this.handlerErrorCount += 1
			}

			return
		}

		// Retain a shallow copy so later mutation of the pipeline's
		// object cannot rewrite what the watcher reports.
		this.store.set(storeKey(info.message.chatId, info.message.id), { ...info.message })
	}
}

/** The validated re-send target a deleted message's retained copy yields: the chat to send to and the content to send. */
export interface DeletedMessageResendTarget {
	chat: string
	content: ContentInput
}

/**
 * Ergonomic restore helper for deletion handlers: turn a
 * DeletedMessageInfo into the exact (chat, content) pair the host's
 * own send path needs to re-send the retained copy. This module
 * sends nothing itself (see the header); what the helper removes is
 * the host-side guesswork — which chat is authoritative (the
 * deletion's chat, cross-checked against the retained copy's own
 * chat) and whether there is a usable copy at all. A deletion the
 * watcher never saw (or has already evicted) is a structured
 * 'runtime/anti-delete-message-unavailable' refusal, never an
 * undefined content the host might send by accident.
 */
export const resendTargetForDeleted = (info: DeletedMessageInfo): DeletedMessageResendTarget => {
	if (!info || typeof info !== 'object') {
		fail('anti-delete-invalid-info', 'a deleted-message info object is required')
	}

	const record = info as unknown as Record<string, unknown>
	if (typeof record['chat'] !== 'string' || (record['chat'] as string).length === 0) {
		fail('anti-delete-invalid-info', 'deleted-message info needs the chat the message was deleted in', { what: 'chat' })
	}

	const message = record['message']
	if (!message || typeof message !== 'object') {
		fail('anti-delete-message-unavailable', 'the deleted message was not retained by the watcher, so there is nothing to re-send', {
			chat: record['chat'] as string
		})
	}

	const stored = message as StoredMessage
	if (typeof stored.chatId === 'string' && stored.chatId.length > 0 && stored.chatId !== record['chat']) {
		fail('anti-delete-invalid-info', 'the retained copy belongs to a different chat than the deletion reports', {
			chat: record['chat'] as string,
			retainedChat: stored.chatId
		})
	}

	if (typeof stored.content !== 'object' || stored.content === null || Array.isArray(stored.content) || Object.keys(stored.content).length === 0) {
		fail('anti-delete-message-unavailable', 'the retained copy carries no content object to re-send', { chat: record['chat'] as string })
	}

	return { chat: record['chat'] as string, content: stored.content }
}

/** Recorded one-call surface: start an anti-delete watch and get its stop handle. */
export const onMessageDeleted = (messages: MessagesService, handler: AntiDeleteHandler, options?: AntiDeleteOptions): AntiDeleteWatcher =>
	new AntiDeleteWatcher(messages, handler, options)
