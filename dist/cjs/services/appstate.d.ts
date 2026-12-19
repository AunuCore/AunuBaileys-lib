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
    readonly labelSchedule: 105;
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
    /**
     * HB-1035 addendum 14: key material for one named key id —
     * the receive path verifies records against the key set
     * each record names, which after a rotation is not always
     * the newest. Absent, only the keys() material verifies.
     */
    keysFor?(keyId: Uint8Array): AppStateKeyMaterial | undefined;
    /** Optional persisted LT state for a collection; a fresh zero state is used when absent. */
    state?(collection: string): AppStateCollectionState | undefined;
}
/**
 * HB-1035 addendum 14: the collections the recorded resync
 * fetch names, in wire order.
 */
export declare const APP_STATE_COLLECTIONS: readonly string[];
/**
 * HB-1035 addendum 14: derive the five working keys from one
 * shared key's 32-byte keyData — HKDF-SHA256 with the
 * recorded info string, 160 bytes split into the
 * AppStateKeyMaterial fields in declaration order (the same
 * construction family the media key derivation records;
 * spec/protocol-strings-audit.md carries the string). The
 * salt is the RFC 5869 default (HashLen zero bytes), which
 * hkdfSync takes explicitly.
 */
export declare const deriveAppStateKeyMaterial: (keyId: Uint8Array, keyData: Uint8Array) => AppStateKeyMaterial;
/** HB-1035 addendum 14: one verified action a resync applied, surfaced for host derivation. */
export interface AppliedAppStateAction {
    collection: string;
    /** The SyncActionData index parts (JSON array the record carried). */
    index: string[];
    operation: PatchOperation;
    /** SyncActionValue field number carrying the action (0 when the value carried none). */
    actionField: number;
    /** SyncActionValue timestamp (ms) the record carried. */
    timestampMs: number;
    /** Encoded inner action message bytes. */
    actionInner: Uint8Array;
}
/** HB-1035 addendum 14: one collection's resync outcome. */
export interface AppStateFetchCollectionResult {
    collection: string;
    /** The version the collection stands at after the fetch. */
    version: number;
    snapshotApplied: boolean;
    patchesApplied: number;
    actions: AppliedAppStateAction[];
}
/** HB-1035 addendum 14: a resync fetch outcome — adopted collections plus the ones that did not sync. */
export interface AppStateFetchResult {
    collections: AppStateFetchCollectionResult[];
    failed: string[];
    /**
     * HB-1035 addendum 26: key ids the fetched state names
     * that this client does not hold. A fetch with no keys
     * still runs — the server's answer names the keys the
     * sync needs, and the caller asks the primary for them
     * (appStateSyncKeyRequest) instead of never starting
     * the syncd chain.
     */
    missingKeyIds: Uint8Array[];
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
/**
 * HB-1035 addendum 45: one external snapshot reference —
 * the ExternalBlobReference shape a large collection's
 * snapshot node carries instead of an inline
 * SyncdSnapshot (wire facts: mediaKey field 1, directPath
 * field 2, fileSizeBytes field 4, fileSha256 field 5,
 * fileEncSha256 field 6). The blob it names is the
 * SyncdSnapshot bytes, media-encrypted under mediaKey.
 */
export interface ExternalSnapshotRef {
    mediaKey: Uint8Array;
    directPath: string;
    fileSizeBytes?: number;
    fileSha256: Uint8Array;
    fileEncSha256?: Uint8Array;
}
/** HB-1035 addendum 45: the download request an external snapshot reference becomes. */
export interface ExternalSnapshotDownloadRequest {
    directPath: string;
    mediaKey: Uint8Array;
    mediaType: 'md-app-state';
    fileSha256: Uint8Array;
    fileEncSha256?: Uint8Array;
}
/**
 * HB-1035 addendum 45: the media-download port the
 * patcher fetches external snapshot blobs through (the
 * MediaService downloadMedia surface, structurally).
 * Without it an external reference fails structured —
 * the collection adopts nothing rather than folding the
 * reference bytes as a snapshot.
 */
export interface AppStateSnapshotDownloader {
    downloadMedia(request: ExternalSnapshotDownloadRequest): Promise<Uint8Array>;
}
export declare class AppStatePatcher implements DomainService {
    private readonly keysProvider?;
    readonly name = "appstate";
    /**
     * HB-1004 addendum 221: the port.query slot, snapshotted
     * and bound at construction (the PairingCodeManager
     * shape) — the constructor used to validate the slot
     * once and then read `this.port.query` live at every
     * send, so a getter flipping after construction (or a
     * mutated shared port object) threw a raw TypeError out
     * of applyPatch/fetchCollections.
     */
    private readonly queryPort;
    /** HB-1035 addendum 45: the external-snapshot download slot, snapshotted and bound at construction like queryPort. */
    private readonly downloadSnapshotMedia;
    private readonly states;
    /** Per-collection tail of the apply queue: patches to one collection run in order. */
    private readonly applyQueue;
    /** HB-982 addendum 99: unsettled patches per collection (running plus queued); entries drop as their patches settle, and dispose() clears the map with the queue. */
    private readonly applyQueueDepth;
    /** Bumped by dispose() so patches still queued at dispose never compute or send (HB-631 add. 2). */
    private generation;
    /** fix1310: resolvers of downloads waiting on dispose; dispose() settles every one. */
    private readonly disposeWaiters;
    private readonly snapshotDownloadTimeoutMs;
    constructor(port: SessionPort, keysProvider?: AppStateKeysProvider | undefined, snapshotDownloader?: AppStateSnapshotDownloader, options?: {
        snapshotDownloadTimeoutMs?: number;
    });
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
    /** HB-1035 addendum 14: the keysFor twin of callKeys — a throwing provider is a structured refusal. */
    private callKeysFor;
    /**
     * HB-1035 addendum 14: resolve the key material a received
     * record names — the provider's keysFor when it answers,
     * else the newest material when the record names it. A
     * record naming a key this client does not hold fails the
     * collection's verification; unverified state is never
     * adopted.
     */
    private resolveKeys;
    private requireKeys;
    private validateKeyMaterial;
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
     * HB-1035 addendum 14: fetch and apply the server state of
     * the named collections — the recorded resync. One iq set
     * (w:sync:app:state) names every pending collection with
     * its current version and return_snapshot at version 0;
     * each returned snapshot/patch payload is MAC-verified and
     * folded through the same LT machinery the send path
     * builds with, and only verified state is adopted (via
     * resyncCollection's validated adoption). A collection
     * whose payload fails verification — or whose patch chain
     * has a version gap — retries once as a snapshot fetch;
     * a second failure lands in `failed` with nothing adopted
     * for it. has_more_patches rounds continue from the
     * adopted version, bounded. Throws only when the fetch
     * itself cannot run (a refused/failed iq, a dispose
     * mid-flight); per-collection verification failures
     * report in the result, and a collection naming an
     * unheld key reports its keyId in missingKeyIds
     * (addendum 26) instead of failing the whole fetch.
     */
    fetchCollections(names: readonly string[]): Promise<AppStateFetchResult>;
    /**
     * HB-1035 addendum 14: apply one fetched collection entry —
     * its snapshot child, its patches child, or neither (an
     * up-to-date collection answers empty). Adoption goes
     * through resyncCollection so the budget and shape gates
     * bind the receive path exactly like a host resync.
     *
     * HB-1035 addendum 16: the entry applies atomically. The
     * snapshot and the patches fold into a working state and
     * adopt into live state only after both folds pass every
     * MAC check; adopting the snapshot first (the previous
     * order) meant a patch MAC failure discarded the
     * snapshot's actions from the result while the adopted
     * version stayed live and was persisted by the resync
     * path, so the next fetch resumed past the snapshot and
     * its actions were lost permanently. On any failure the
     * live state and version remain exactly as before the
     * fetch, and the snapshot retry re-asks from that version.
     */
    /**
     * HB-1035 addendum 26: whether usable material is held
     * for one keyId — a named provider answer that
     * validates, or the latest material naming the same id.
     */
    private holdsKey;
    /**
     * HB-1035 addendum 26: the key ids one fetched entry
     * names that this client does not hold — the snapshot's
     * own keyId (field 4) and every record's, plus each
     * patch's (field 6) and its mutations'. Malformed
     * payloads name nothing here: the fold's own failure
     * already classified them, and a key request built on
     * unparseable bytes would ask for garbage.
     */
    private missingKeyIdsOf;
    /**
     * HB-1035 addendum 45: resolve a snapshot node's bytes
     * to the SyncdSnapshot bytes to fold. An inline
     * snapshot resolves to itself; an
     * ExternalBlobReference downloads its blob through
     * the media port ('md-app-state' decryption and hash
     * verification live there) and resolves to the
     * downloaded bytes, size-checked against the
     * reference. A dispose landing mid-download refuses
     * the fold — the generation moved, and adopting into
     * a disposed patcher would resurrect cleared state.
     */
    private resolveSnapshotBytes;
    private applyFetchedCollection;
    /**
     * HB-1035 addendum 14: fold a SyncdSnapshot from a fresh
     * state — every record's value MAC verifies under the key
     * it names, the fold follows the send path's LT rules
     * (a repeated index subtracts its previous value first),
     * and the snapshot MAC verifies over the folded hash
     * before the state is returned for adoption.
     */
    private foldSnapshot;
    /**
     * HB-1035 addendum 14: fold SyncdPatch payloads onto
     * `base`, in order. A patch at or below the base version
     * is already reflected (an own patch echo) and skips; a
     * patch past the next version is a gap the snapshot
     * retry repairs. Every mutation's value MAC verifies
     * under its operation byte, and each patch's
     * snapshot/patch MACs verify over the folded state
     * before the fold is returned.
     *
     * HB-1035 addendum 16: the base arrives from the caller
     * instead of being read from live state — an entry
     * carrying a snapshot folds its patches onto the staged
     * snapshot state, and nothing adopts until the whole
     * entry verifies. The fold works on copies of the base
     * hash and index map, so the base is never mutated.
     */
    private foldPatches;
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
/**
 * HB-1062 recorded schema facts: the broadcast-list schema
 * is `business_broadcast_list`, it lives in the `regular`
 * collection at apiVersion 1, and its mutations are SET
 * and REMOVE (the patch hash is the patcher's ordinary LT
 * fold — no schema-specific hash construction is
 * recorded). The SyncActionValue field number and the
 * inner action layout are NOT recorded in the ledger, so
 * the spec builders below take the recorded action bytes
 * from the caller instead of inventing a field number:
 * this layer allocates the collection, the version, the
 * index head (the schema name, the index convention every
 * recorded schema in this tree follows), the operation,
 * and the record/event derivation around them.
 */
export declare const BUSINESS_BROADCAST_LIST_SCHEMA = "business_broadcast_list";
export declare const BUSINESS_BROADCAST_LIST_COLLECTION = "regular";
export declare const BUSINESS_BROADCAST_LIST_API_VERSION = 1;
/** Local v3 bound on the participants one broadcast-list record names. */
export declare const MAX_BROADCAST_LIST_PARTICIPANTS = 1024;
export interface BroadcastListRecord {
    /** List id (the digit user part of the `<id>@broadcast` address). */
    id: string;
    name?: string;
    /** Member user addresses, in caller order. */
    participants: string[];
}
/** The recorded action a broadcast-list mutation carries: its SyncActionValue field and inner bytes. */
export interface BroadcastListRecordedAction {
    actionField: number;
    actionInner: Uint8Array;
}
/** Validate one broadcast-list id: the digit user part of a broadcast address, or the address itself. */
export declare const validateBroadcastListId: (input: unknown) => string;
/** Validate one broadcast-list record for a SET mutation or an upsert event. */
export declare const validateBroadcastListRecord: (input: unknown) => BroadcastListRecord;
/** The SET patch spec for one broadcast-list record (HB-1062). */
export declare const broadcastListSetSpec: (recordInput: unknown, actionInput: unknown) => AppStatePatchSpec;
/** The REMOVE patch spec for one broadcast-list id (HB-1062). */
export declare const broadcastListRemoveSpec: (idInput: unknown, actionInput: unknown) => AppStatePatchSpec;
/**
 * Derive the 'broadcast-lists.upsert' / 'broadcast-lists.delete'
 * event an applied app-state action represents (HB-1062),
 * or undefined when the action is not a broadcast-list
 * mutation. The list id rides the index; the record body
 * is host-derived from the action's recorded inner bytes,
 * exactly as other applied actions surface.
 */
export declare const broadcastListEventFromAction: (action: AppliedAppStateAction) => {
    event: "broadcast-lists.upsert";
    id: string;
} | {
    event: "broadcast-lists.delete";
    id: string;
} | undefined;
export interface LabelScheduleWindow {
    /** Days the window applies to (day numbers 0..7 as the schema enumerates them). */
    days: number[];
    /** Window start, minutes into the day (0..1440). */
    startMinutes: number;
    /** Window end, minutes into the day (0..1440). */
    endMinutes: number;
}
export interface LabelScheduleAction {
    notificationScheduleEnabled?: boolean;
    windows?: LabelScheduleWindow[];
    muteOutside?: boolean;
    hideOutside?: boolean;
    /** Epoch ms until which the label stays unmuted outside its windows. */
    unmutedUntilMs?: number;
    /** Epoch ms until which the label stays unhidden outside its windows. */
    unhiddenUntilMs?: number;
}
/** Most windows one label schedule may carry (invariant A). */
export declare const MAX_LABEL_SCHEDULE_WINDOWS = 64;
/** Encode one label schedule action into its SyncActionValue field-105 inner bytes (D-2945-A). */
export declare const encodeLabelScheduleAction: (input: unknown) => Uint8Array;
/** Decode SyncActionValue field-105 inner bytes into a label schedule action (D-2945-A). */
export declare const decodeLabelScheduleAction: (bytes: unknown) => LabelScheduleAction;
/**
 * Derive the label schedule an applied app-state action
 * carries (D-2945-A), or undefined when the action is not
 * a field-105 label schedule. The index parts ride
 * verbatim for the host's label derivation, like the
 * other label actions.
 */
export declare const labelScheduleFromAction: (action: AppliedAppStateAction) => {
    index: string[];
    schedule: LabelScheduleAction;
} | undefined;
//# sourceMappingURL=appstate.d.ts.map