import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import { AppStatePatcher } from './appstate.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
import { type BusinessInfo, type FeatureInfo, type SidelistInfo } from './usync-protocols.js';
export interface ContactStatus {
    jid: string;
    status: string | null;
    setAt?: Date;
}
export interface OnWhatsAppResult {
    jid: string;
    exists: boolean;
    /**
     * Present and false only for a number the server returned no entry
     * for: such a number was never verified either way, which must stay
     * distinguishable from a server-confirmed `exists: false`. Entries
     * the server did answer carry no `verified` field.
     */
    verified?: boolean;
}
export declare class ContactsService implements DomainService {
    private readonly port;
    private readonly bus?;
    readonly name = "contacts";
    private readonly iq;
    private readonly patcher;
    /**
     * HB-631 addendum 6: the disposed latch — dispose()
     * was a no-op, so every query, patch and emit still
     * departed from a disposed service, and the patcher
     * this service owns was never disposed, so its queued
     * patches sent after teardown. Only an owned patcher
     * is disposed here; a host-injected patcher stays
     * the host's lifecycle (the chats shape).
     */
    private disposedFlag;
    private readonly ownsPatcher;
    private assertLive;
    /**
     * HB-1004 addendum 200: the bus emit slot, snapshotted
     * and bound at construction (the addendum 187 shape) —
     * every emit site read `this.bus?.emit` live, so an
     * emit getter turning hostile after construction threw
     * raw after the query had already landed.
     */
    private readonly busEmit;
    /**
     * HB-1069: the tc-token attach slot, snapshotted like
     * the bus emit — the profile-picture query carries the
     * stored trusted-contact token for regular users
     * (never for our own picture: the recorded behaviour
     * is that the server never answers a self query
     * carrying one).
     */
    private readonly portBuildTcTokenNode;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap> | undefined, patcher?: AppStatePatcher);
    start(): void;
    dispose(): void;
    /**
     * HB-1004 addendum 209: the patcher is a host
     * injection — its applyPatch was evaluated as
     * adoptThenable's argument, so a synchronous throw
     * (or a slot flipped hostile after construction)
     * escaped raw before adoption ever saw a result
     * (the chats mirror wraps this since addendum 200).
     * The call itself is wrapped: a structured failure
     * passes through, anything else is the app-state
     * provider verdict.
     */
    private applyPatch;
    /**
     * HB-1004 addendum 209: forward one event through
     * the bound snapshot, isolated — a host emit that
     * throws synchronously (or returns a rejecting
     * thenable) loses this event only; it must never
     * fail a call whose query or patch already landed
     * (the group-service shape).
     */
    private emitEvent;
    /** Run one single-protocol USync query and return the <list> node. */
    private usync;
    fetchStatus(jid: string): Promise<ContactStatus>;
    onWhatsApp(numbers: string[]): Promise<OnWhatsAppResult[]>;
    /** D-1741-B: USync `business` protocol — a contact's verified name + profile tag. */
    fetchBusinessInfo(jid: string): Promise<BusinessInfo>;
    /** D-1741-C: USync `sidelist` protocol — the side-list entry type for a contact known via LID addressing. */
    fetchSidelistInfo(jid: string): Promise<SidelistInfo>;
    /**
     * D-1741-C: delete one contact's sidelist entry. Composes the
     * recorded sidelist query element with the recorded delete user
     * element (buildSidelistDeleteUserElement) over the same USync
     * transport as fetchSidelistInfo — until now that builder was
     * exported with no service method riding it, so a host had to
     * assemble the whole USync stanza itself to use it.
     */
    deleteSidelistEntry(jid: string): Promise<void>;
    /** D-1741-D: USync `feature` protocol — a contact device's feature flags. */
    fetchDeviceFeatures(jid: string): Promise<FeatureInfo>;
    /** HB-1069: our own picture never carries a tc-token. */
    private isSelfPictureTarget;
    /**
     * HB-1069: read and judge the stored tc-token node for
     * one picture target. Any failure or off-shape answer
     * degrades to no token — the picture query itself is
     * never refused over a token read.
     */
    private tcTokenNodeFor;
    profilePictureUrl(jid: string, type?: 'preview' | 'image'): Promise<string | undefined>;
    fetchBlocklist(): Promise<string[]>;
    updateBlockStatus(jid: string, action: 'block' | 'unblock'): Promise<void>;
    addOrEditContact(jid: string, contact: {
        fullName: string;
        firstName?: string;
    }): Promise<void>;
    removeContact(jid: string): Promise<void>;
}
//# sourceMappingURL=contacts.d.ts.map