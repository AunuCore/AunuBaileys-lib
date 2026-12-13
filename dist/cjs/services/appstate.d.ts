import type { SessionPort } from '../client/client.js';
import type { BinaryNode } from '../kernel/codec/node.js';
import type { DomainService } from './host.js';
/** SyncActionValue field numbers (wire facts from the generated schema). */
export declare const SYNC_ACTION_FIELD: Readonly<{
    readonly star: 2;
    readonly contact: 3;
    readonly mute: 4;
    readonly pin: 5;
    readonly archive: 17;
    readonly markRead: 20;
    readonly clearChat: 21;
    readonly deleteChat: 22;
    readonly favorites: 56;
}>;
/** Mutation operation values (wire facts): SET = 0, REMOVE = 1. */
export type PatchOperation = 'SET' | 'REMOVE';
export interface AppStateKeyMaterial {
    /** Raw key-id bytes the server issued for this key set. */
    keyId: Uint8Array;
    indexKey: Uint8Array;
    valueEncryptionKey: Uint8Array;
    valueMacKey: Uint8Array;
    snapshotMacKey: Uint8Array;
    patchMacKey: Uint8Array;
}
export interface AppStateCollectionState {
    version: number;
    /** 128-byte LT-hash accumulator. */
    hash: Uint8Array;
    /** base64(indexMac) -> valueMac for every live index. */
    indexValueMap: ReadonlyMap<string, Uint8Array>;
}
export interface AppStateKeysProvider {
    keys(): AppStateKeyMaterial | undefined;
    /** Optional persisted LT state for a collection; a fresh zero state is used when absent. */
    state?(collection: string): AppStateCollectionState | undefined;
}
export interface AppStatePatchSpec {
    /** Collection (patch) name, e.g. 'regular_low'. */
    collection: string;
    /** Index parts; JSON-encoded verbatim into the patch index. */
    index: string[];
    apiVersion: number;
    operation: PatchOperation;
    /** SyncActionValue field number carrying the action. */
    actionField: number;
    /** Encoded inner action message bytes. */
    actionInner: Uint8Array;
    /** Action timestamp in ms; defaults to now. */
    timestampMs?: number;
    /**
     * D-1704-K: the sending device's index, stamped as SyncdPatch
     * field 8 when present. The donor derives it from the own JID's
     * device part; this layer takes it from the caller because the
     * patcher holds no own-JID state.
     */
    deviceIndex?: number;
}
export declare class AppStatePatcher implements DomainService {
    private readonly port;
    private readonly keysProvider?;
    readonly name = "appstate";
    private readonly states;
    /** Per-collection tail of the apply queue: patches to one collection run in order. */
    private readonly applyQueue;
    /** HB-982 addendum 99: unsettled patches per collection (running plus queued); entries drop as their patches settle, and dispose() clears the map with the queue. */
    private readonly applyQueueDepth;
    /** Bumped by dispose() so patches still queued at dispose never compute or send (HB-631 add. 2). */
    private generation;
    constructor(port: SessionPort, keysProvider?: AppStateKeysProvider | undefined);
    start(): void;
    dispose(): void;
    /** True when key material is available and patches can be sent. */
    get hasKeys(): boolean;
    /**
     * HB-676 add. 16: the keys provider is a host injection — a
     * keys()/state() that THROWS when called used to escape
     * buildPatchNode/applyPatch as a raw host error. Wrap both
     * call sites into a structured KernelError, the
     * MediaService.clockNow pattern.
     */
    private callKeys;
    private callState;
    private requireKeys;
    private stateFor;
    /**
     * HB-593 addendum 4: the preview twin of stateFor. buildPatchNode
     * promises purity ("building consumes no version and folds no
     * hash"), but computePatch reached stateFor, which stored a
     * fresh state and permanently consumed one of the
     * MAX_COLLECTIONS slots — sixteen previews of distinct
     * collections locked the seventeenth real patch out. A preview
     * of an untracked collection folds on an ephemeral state that
     * is never stored and never budget-checked; only applyPatch
     * (through stateFor) spends a slot.
     */
    private stateForPreview;
    /**
     * Build the full patch iq node for a spec without sending it.
     * Pure with respect to local state: building consumes no version
     * and folds no hash — only a successful `applyPatch` advances the
     * collection. The node is therefore a preview: send it through
     * `applyPatch`, not by hand, or the version it carries will be
     * reused by the next patch.
     * Throws 'service/requires-app-state-keys' when no keys are available.
     */
    buildPatchNode(spec: AppStatePatchSpec): BinaryNode;
    /** Read-only snapshot of a collection's local LT state, or undefined when never patched. */
    collectionState(collection: string): AppStateCollectionState | undefined;
    /**
     * Replace a collection's local LT state with a snapshot the server
     * is known to hold (for example after a snapshot fetch). Use this
     * when the local version is suspected to have diverged from the
     * server — for example after repeated patch failures against a
     * collection whose server state moved on without us. The snapshot
     * is copied in; later patches build on it.
     */
    resyncCollection(collection: string, snapshot: AppStateCollectionState): void;
    /**
     * HB-1004 add. 44: read every spec field exactly once into a
     * plain copy. The guards and the encoder used to re-read the
     * caller's object (index elements, timestampMs, deviceIndex,
     * collection), so a getter flipping between reads defeated
     * the index-element guard, fed NaN to the timestamp varint,
     * or committed the patch against a different collection.
     */
    private snapshotSpec;
    /**
     * Compute the patch node and the post-patch state for a spec,
     * without touching live state. Everything is folded on copies of
     * the collection's version, hash and index map; the caller commits
     * `nextState` only after the server accepts the patch.
     */
    private computePatch;
    /**
     * Build and send one patch; resolves only after the server answers.
     * Patches to the same collection run in order: two concurrent
     * patches must not compute from the same base version, and a
     * failed patch must not consume a version the next patch then
     * skips. The local version, hash and index map advance only after
     * the server accepts the patch.
     */
    applyPatch(spec: AppStatePatchSpec): Promise<void>;
    private applyPatchOnce;
    private generateMac;
}
/** Encode a one-bool-field inner action message (star/pin/archive/read shape). */
export declare const boolAction: (value: boolean) => Uint8Array;
//# sourceMappingURL=appstate.d.ts.map