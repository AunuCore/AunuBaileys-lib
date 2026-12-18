/** Storage port (this tree's own contract): read/write the whole stored text. */
export interface VersionStorage {
    read(): Promise<string | undefined>;
    write(text: string): Promise<void>;
}
/** Fetch port: answer the newest version the host can learn about. */
export type FetchLatestVersion = () => Promise<number[]>;
export interface VersionStoreOptions {
    /** Path of the on-disk memory file (recorded surface). Ignored when `storage` is injected. */
    file?: string;
    /** Fetch port for the latest version; without it, resolve() can only return the remembered version. */
    fetchLatest?: FetchLatestVersion;
    /** Storage port override (tests, non-file hosts). */
    storage?: VersionStorage;
    /** Bound on one port call (storage read/write, fetchLatest) in ms (sanitised). A port that never settles times out at the bound — a read counts as nothing stored, a write as a best-effort failure, a fetch as a failed fetch — so no commit-chain link can park every later resolve forever (HB-1000 addendum 3). Default 10000. */
    portTimeoutMs?: number;
}
/** Default bound on one VersionStore port call (HB-1000 addendum 3): mirrors the version fetch's own 10 s budget. */
export declare const VERSION_PORT_TIMEOUT_MS = 10000;
export interface VersionStore {
    /** The newest version known: the newer of the remembered and the freshly fetched, persisted when the fetch wins. */
    resolve(): Promise<number[]>;
    /** The remembered version only, without fetching. */
    remembered(): Promise<number[] | undefined>;
}
/** Lexicographic per-component comparison; missing components count as 0. Returns a negative, zero, or positive number. */
export declare const compareVersions: (a: number[], b: number[]) => number;
/** The newer of two versions (the first wins ties). */
export declare const newerVersion: (a: number[], b: number[]) => number[];
/**
 * Create a version memory store (recorded surface, entry J).
 * Instances over one storage or file in this process —
 * including instances from the package's other module copy
 * (dual ESM+CJS) — share one commit chain (HB-1000 addendum
 * 11), so concurrent resolves never regress the remembered
 * floor. Separate processes over one file are NOT
 * coordinated: run one writer process per memory file.
 */
export declare const createVersionStore: (options: VersionStoreOptions) => VersionStore;
//# sourceMappingURL=version-store.d.ts.map