import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import { AppStatePatcher } from './appstate.js';
import { type ChatThemeInput, type ContentInput } from './message-proto.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
export interface ChatModification {
    archive?: boolean;
    pin?: boolean;
    /** Mute end timestamp in seconds, or null to unmute. */
    mute?: number | null;
    markRead?: boolean;
    delete?: boolean;
    clear?: boolean;
    star?: {
        messageId: string;
        fromMe?: boolean;
        starred: boolean;
        participant?: string;
    };
}
export declare class ChatsService implements DomainService {
    private readonly bus?;
    readonly name = "chats";
    private readonly patcher;
    /**
     * HB-1004 addendum 200: the bus emit slot, snapshotted
     * and bound at construction (the addendum 187 shape) —
     * every emit site read `this.bus?.emit` live, so an
     * emit getter turning hostile after construction threw
     * raw after the patch had already landed.
     */
    private readonly busEmit;
    /**
     * HB-631 addendum 4: the disposed latch. dispose() was a
     * no-op — patches still departed and emits still published
     * from a disposed service, and the patcher this service
     * owns was never disposed, so its queued patches sent
     * after teardown. Only an owned patcher is disposed here;
     * a host-injected patcher stays the host's lifecycle.
     */
    private disposedFlag;
    private readonly ownsPatcher;
    private assertLive;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap> | undefined, patcher?: AppStatePatcher);
    start(): void;
    dispose(): void;
    private apply;
    /**
     * HB-1004 addendum 209: forward one event through
     * the bound snapshot, isolated — a host emit that
     * throws synchronously (or returns a rejecting
     * thenable) loses this event only; it must never
     * fail a call whose patch already landed, nor skip
     * the modifications behind it in the same call (the
     * group-service shape).
     */
    private emitEvent;
    /** Apply one chat modification: every key present is applied, in the order below. */
    chatModify(jid: string, mod: ChatModification): Promise<void>;
    archiveChat(jid: string, archived: boolean): Promise<void>;
    pinChat(jid: string, pinned: boolean): Promise<void>;
    muteChat(jid: string, muteEndTimestampSeconds: number | null): Promise<void>;
    /**
     * Mute for a relative duration instead of an absolute end
     * timestamp: the host no longer does its own clock arithmetic
     * (the classic seconds-vs-milliseconds slip produced mutes
     * ending in 1970 or in the year 56000). The duration is a
     * positive safe integer of seconds bounded by
     * MAX_MUTE_DURATION_SECONDS; `nowSeconds` is injectable for
     * tests and defaults to the current time.
     */
    muteChatFor(jid: string, durationSeconds: number, nowSeconds?: number): Promise<void>;
    markChatRead(jid: string, read?: boolean): Promise<void>;
    deleteChat(jid: string): Promise<void>;
    clearChat(jid: string): Promise<void>;
    starMessage(jid: string, messageId: string, starred: boolean, fromMe?: boolean, participant?: string): Promise<void>;
    /**
     * Favorites: one patch against the 'favorites' index of the
     * 'regular_low' collection (apiVersion 5). The action is
     * SyncActionValue field 56, a repeated list of favorite entries
     * whose field 1 is the chat id; adding uses a SET mutation and
     * removing a REMOVE mutation.
     */
    addToFavorites(jids: string[]): Promise<void>;
    removeFromFavorites(jids: string[]): Promise<void>;
    private favoritesPatch;
    /**
     * D-1698-B / D-1704-J: build the recorded direct-chat theme
     * content (a protocol message of type CHAT_THEME_SETTING carrying
     * the theme setting) for a host to send through the messages
     * service. The input is validated by running it through the one
     * shared content builder, so a malformed theme fails here with
     * the builder's structured error, not at send time.
     */
    buildDirectChatThemeContent(input: ChatThemeInput): ContentInput;
    setDirectChatWallpaper(jid: string, imageBytes?: Uint8Array): Promise<never>;
    resetDirectChatWallpaper(jid: string): Promise<never>;
    setDirectChatColorScheme(jid: string, scheme: string): Promise<never>;
    /** Exposed for tests and hosts that need the encoded index bytes. */
    static encodeIndex(index: string[]): Uint8Array;
}
//# sourceMappingURL=chats.d.ts.map