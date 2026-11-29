/** Server derived for an interop JID whose wire form carries none (wire fact). */
export declare const INTEROP_DEFAULT_SERVER = "interop";
export interface ParsedInteropJid {
    /** Integrator index, a uint16 on the wire. */
    integrator: number;
    user: string;
    server: string;
    /** Device index (uint16 on the wire), present only when the string form carries one. */
    device?: number;
}
/**
 * Parse the recorded interop JID string form. Returns undefined when
 * the value does not match it — a plain JID, a missing integrator
 * prefix, or an out-of-range integrator/device all land here.
 */
export declare const parseInteropJid: (value: unknown) => ParsedInteropJid | undefined;
/** True when the value matches the recorded interop JID string form. */
export declare const isInteropJid: (value: unknown) => boolean;
export interface InteropHelpers {
    isInteropJid: typeof isInteropJid;
    parseInteropJid: typeof parseInteropJid;
}
/** Build the interop helper surface (the implemented part of the interop family). */
export declare const createInteropHelpers: () => InteropHelpers;
//# sourceMappingURL=interop.d.ts.map