import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
export type PresenceType = 'available' | 'unavailable' | 'composing' | 'recording' | 'paused';
/** HB-1043 addendum 29: bound on one presence port send — a host sendNode that never settles parked sendPresenceUpdate/presenceSubscribe forever, past dispose. Expiry is a may-still-deliver timeout verdict; the abandoned call stays subscribed through the race. */
export declare const PRESENCE_SEND_TIMEOUT_MS = 30000;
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
     * HB-631 addendum 6: the disposed latch, separate
     * from `started` — dispose() only silenced the
     * inbound handlers, so sendPresenceUpdate,
     * presenceSubscribe and the self-echo emit still
     * departed from a disposed service. Sending before
     * the first start() stays legal (the latch starts
     * clear); a dispose refuses outbound work until the
     * next start().
     */
    private disposedFlag;
    /**
     * HB-631 addendum 15: the outbound lifecycle epoch.
     * The latch refuses sends STARTED after a dispose,
     * but a send already waiting on its tc-token attach
     * departed from the disposed service, and across a
     * dispose -> start cycle its self-echo regressed
     * the host's presence store. Outbound calls pin the
     * epoch at their head; dispose and a revive start
     * move it. (The inbound side already rides
     * subscriptionGeneration.)
     */
    private lifecycleEpoch;
    /** HB-1043 addendum 29: dispose waiters for in-flight port sends — each send registers one and removes it as its race settles; dispose() fires and clears the set so a parked send settles with the disposed verdict instead of outliving the service. */
    private readonly sendDisposeWaiters;
    private assertLive;
    private epochCurrent;
    /** Refuse a send that would depart from a dead lifecycle epoch. */
    private assertEpoch;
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
    /**
     * HB-1069: the optional tc-token attach-node port,
     * snapshotted like the required slots. Absent on a port
     * without a token store — targeted presence stanzas then
     * depart without a token node, as before.
     */
    private readonly portBuildTcTokenNode;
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
     * HB-676 addendum 132: sendNode is typed void, so an
     * async host implementation is type-legal — its
     * discarded result orphaned the rejection and the
     * caller resolved before the stanza departed (the
     * self-echo announced a presence that never left).
     * The send is awaited and an async failure takes
     * the same send verdict as a sync throw.
     */
    private sendPresenceNode;
    /**
     * HB-1069: attach the peer's stored trusted-contact
     * token to one targeted presence stanza (a subscribe or
     * a chatstate naming a regular user). The attach is
     * best-effort beside the presence verdict: the read is
     * bounded, every failure degrades to "no token node",
     * and the node the port answers is validated at this
     * boundary (the recorded <tctoken t="..."> shape, token
     * bytes within the stored-token cap) and copied before
     * it rides the stanza. An untargeted stanza (the global
     * available/unavailable announce) and a non-regular
     * target attach nothing.
     */
    private attachTcToken;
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