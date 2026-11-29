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
}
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
/** Create a version memory store (recorded surface, entry J). */
export declare const createVersionStore: (options: VersionStoreOptions) => VersionStore;
//# sourceMappingURL=version-store.d.ts.map