import type { MessagesService, StoredMessage } from './messages.js';
/** Recorded default retention: 2,000 messages. */
export declare const ANTI_DELETE_DEFAULT_MAX_MESSAGES = 2000;
/** Recorded default retention: 6 hours. */
export declare const ANTI_DELETE_DEFAULT_TTL_MS: number;
export interface DeletedMessageInfo {
    /** Chat the deleted message belonged to. */
    chat: string;
    /** JID of the sender of the delete (the deleter), as committed by the pipeline. */
    deletedBy: string;
    /** The retained copy, or undefined when the message was never seen, expired, or was evicted. */
    message?: StoredMessage;
}
export type AntiDeleteHandler = (info: DeletedMessageInfo) => void | Promise<void>;
export interface AntiDeleteOptions {
    /** Retention cap; sanitised to a positive safe integer. Default 2,000 (recorded). */
    maxMessages?: number;
    /** Retention TTL in milliseconds; sanitised to a positive finite value. Default 6 hours (recorded). */
    ttlMs?: number;
    /** Clock override for tests. */
    now?: () => number;
}
/**
 * Watch a MessagesService for deletions and report them with the
 * retained copy of the deleted message. Construction starts the
 * watch; stop() ends it and releases everything.
 */
export declare class AntiDeleteWatcher {
    /** Handler failures observed (isolated, counted — never thrown into the pipeline). */
    handlerErrorCount: number;
    private readonly store;
    private readonly handler;
    private readonly previous;
    private readonly hook;
    private readonly messages;
    private stopped;
    constructor(messages: MessagesService, handler: AntiDeleteHandler, options?: AntiDeleteOptions);
    /** Number of messages currently retained. */
    get size(): number;
    /** The retained copy of one message, if the watcher saw and still holds it. */
    retained(chat: string, id: string): StoredMessage | undefined;
    /** Stop watching: restore the previous content hook and clear the retention store. Idempotent. */
    stop(): void;
    private handleContent;
}
/** Recorded one-call surface: start an anti-delete watch and get its stop handle. */
export declare const onMessageDeleted: (messages: MessagesService, handler: AntiDeleteHandler, options?: AntiDeleteOptions) => AntiDeleteWatcher;
//# sourceMappingURL=anti-delete.d.ts.map