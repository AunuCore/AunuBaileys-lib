import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
export type PresenceType = 'available' | 'unavailable' | 'composing' | 'recording' | 'paused';
export declare class PresenceService implements DomainService {
    private readonly port;
    private readonly bus?;
    readonly name = "presence";
    private presenceUnsubscribe;
    private chatstateUnsubscribe;
    /**
     * HB-899 addendum 14: the subscription generation and
     * the started latch. dispose() cleared each handle
     * before calling it, so a throwing unsubscribe was lost
     * forever — the orphaned handler passed the
     * handle-presence guard again after restart and emitted
     * twice. Handles now survive a failed release for the
     * next dispose/start retry, and the generation keeps a
     * handler whose release never landed inert.
     */
    private subscriptionGeneration;
    private started;
    /**
     * HB-1004 addendum 187: the bus emit slot, snapshotted and
     * bound at construction. emitPresence read `this.bus?.emit`
     * live on every call — a bus whose emit getter turned
     * hostile after construction threw raw AFTER the stanza
     * had already departed.
     */
    private readonly busEmit;
    /**
     * HB-1004 addendum 211: the port slots, snapshotted
     * and bound at construction (the busEmit shape) —
     * the constructor validated onNode/sendNode/creds
     * once and every call site then read them live off
     * the port, so a getter flipping after construction
     * threw raw mid-send.
     */
    private readonly portOnNode;
    private readonly portSendNode;
    private readonly portCreds;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap> | undefined);
    /**
     * HB-1004 addendum 211: subscribe through the bound
     * slot, wrapped — a host onNode throwing
     * synchronously escaped start() raw instead of the
     * structured refusal its handle verdicts take.
     */
    private subscribePresence;
    /**
     * HB-1004 addendum 211: send through the bound slot,
     * wrapped — a host sendNode throwing synchronously
     * escaped raw; a structured failure passes through,
     * anything else is the send verdict.
     */
    private sendPresenceNode;
    start(): void;
    /**
     * HB-899 addendum 14: attempt both retained handles; a
     * handle clears only when its release lands (no sync
     * throw), so a failed release is retried by the next
     * dispose()/start() instead of being lost. Every handle
     * is attempted in this pass regardless.
     */
    private releaseRetained;
    dispose(): void;
    private handlePresence;
    private handleChatstate;
    /**
     * HB-1004 addendum 200: snapshot the session identity
     * under a guard — a creds/me/id/name getter throwing
     * escaped raw before the not-authenticated verdict
     * could form. An identity that cannot be read is an
     * identity not known.
     */
    private snapshotIdentity;
    private emitPresence;
    sendPresenceUpdate(type: PresenceType, jid?: string): Promise<void>;
    presenceSubscribe(jid: string): Promise<void>;
}
//# sourceMappingURL=presence.d.ts.map