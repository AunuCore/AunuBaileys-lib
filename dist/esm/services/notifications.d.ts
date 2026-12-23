import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { BinaryNode } from '../kernel/codec/node.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
export interface NotificationsOptions {
    /** Called with the collection name when an app-state sync mark reports it dirty. */
    onAppStateDirty?: (collection: string) => void;
    /**
     * Called when a devices notification reports a peer's device list
     * changed; the host invalidates its cached device list for `user`
     * (this layer keeps no device cache of its own).
     */
    onDevicesUpdate?: (update: {
        user: string;
        action: string;
        devices: string[];
    }) => void;
    /**
     * Called when the server reports the remaining pre-key count below
     * the low threshold; the host tops the pre-key pool up (the upload
     * itself belongs to the session layer).
     */
    onPreKeyCountLow?: (count: number) => void;
    /** Called when the account default disappearing mode changes (duration and setting timestamp, seconds). */
    onDisappearingMode?: (durationSeconds: number, timestampSeconds: number) => void;
}
/**
 * HB-904: read a low pre-key count out of an `encrypt` notification
 * stanza, or undefined when the stanza carries no usable low count.
 * The session layer (Client) reuses this directly on its notification
 * route: NotificationsService is never constructed in-tree, so its
 * onPreKeyCountLow callback has no consumer — without this shared
 * read, a mid-connection low-count report would never trigger a
 * top-up. The stanza must come from the server, and the count must
 * parse strictly (a garbage count collapsed to 0 used to fire a
 * spurious top-up request, HB-874).
 */
export declare const lowPreKeyCountFromNotification: (node: BinaryNode, from: string) => number | undefined;
export declare class NotificationsService implements DomainService {
    private readonly port;
    private readonly bus?;
    readonly name = "notifications";
    private readonly offs;
    /** Handles whose async release ack has not settled yet (fix1927). */
    private readonly pendingReleases;
    /**
     * HB-899 addendum 11: set by dispose() before any release is
     * attempted — a subscription whose unsubscribe cannot run
     * (a handle revoked after start) stays registered at the
     * port, and this flag is what keeps it inert. start()
     * clears it only on a fresh commit.
     */
    private stopped;
    /**
     * HB-631 addendum 17: the parse generation. The
     * stopped latch silences a stanza's remaining emits
     * after a reentrant dispose (addendum 6), but a
     * reentrant dispose -> start clears the latch, so
     * the stanza's remaining children published into
     * the new lifecycle as fresh facts. handle() pins
     * the generation; dispose and start move it; every
     * parse emit/callback checks its pin.
     */
    private generation;
    private readonly options;
    /**
     * HB-1004 addendum 200: the bus emit slot, snapshotted
     * and bound at construction (the addendum 187 shape) —
     * every emit site read `this.bus?.emit` live, so an
     * emit getter turning hostile after construction threw
     * raw mid-stanza and dropped the children behind it.
     */
    private readonly busEmit;
    /**
     * HB-1004 addendum 211: the port.onNode slot,
     * snapshotted and bound at construction — start()
     * read it live off the port, so a getter flipping
     * after construction threw raw at subscribe time.
     */
    private readonly portOnNode;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap> | undefined, options?: NotificationsOptions);
    /**
     * HB-676 add. 27: host callbacks may be async (the option types
     * are `=> void`, which an async function satisfies), so a
     * rejecting callback used to escape as an unhandled rejection —
     * handle()'s try/catch only ever saw synchronous throws. Capture
     * the return value and swallow a thenable's rejection; a
     * synchronous throw is isolated the same way so one bad callback
     * cannot drop the stanza's remaining children.
     */
    /**
     * HB-1004 addendum 209: forward one event through
     * the bound snapshot, isolated per emit — a host
     * emit that throws synchronously (or returns a
     * rejecting thenable) loses this event only; it
     * must never abort the stanza's remaining children
     * or throw out of the parse path (the invokeCallback
     * isolation, applied to the bus side).
     */
    private emitEvent;
    private invokeCallback;
    start(): void;
    dispose(): void;
    private handle;
    private parse;
    private parseGroupNotification;
    private parseAccountSync;
    /** HB-667/HB-713: the server asks for one app-state collection to be refetched — the same dirty route account_sync uses. */
    private parseServerSync;
    /** HB-666/HB-713: a contact photo or group icon was set or deleted. */
    private parsePicture;
    /** HB-672/HB-713: channel activity pushed by the server, mapped onto the registered newsletter events. */
    private parseNewsletterNotification;
    /** HB-713: a Mex push; only the message-capping operation has a registered event in this layer. */
    private parseMexNotification;
    /**
     * One capping update attempt: 'quota' when it emitted
     * a stated cap, 'quota-less' when it parsed as a
     * capping update stating no quota (the caller emits
     * the recorded empty update only if no quota wins),
     * undefined when the candidate is unusable.
     */
    /**
     * One reachout-timelock push attempt: 'stated' when it
     * emitted a payload carrying an is_active fact,
     * 'fact-less' when the payload parsed but stated no
     * is_active boolean (the caller emits the inactive
     * fallback only if no stated update wins, HB-856
     * addendum 4), undefined when unusable. The payload
     * sits under data[REACHOUT_TIMELOCK_NOTIFY_PATH] in the
     * same envelope the capping push uses.
     */
    private parseMexReachoutUpdate;
    private parseMexCappingUpdate;
    /** HB-713: a peer's device list changed; the host owns the device cache, so the delta goes to its callback. */
    private parseDevicesNotification;
    /** HB-713: the server reports the remaining pre-key count; a low count is the host's top-up trigger. */
    private parseEncryptNotification;
}
//# sourceMappingURL=notifications.d.ts.map