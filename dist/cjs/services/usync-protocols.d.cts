import type { BinaryNode } from '../kernel/codec/node.js';
export interface BusinessInfo {
    verifiedName?: string;
    verifiedLevel?: string;
    profileTag?: string;
    pnJid?: string;
}
/** Query element: <business> with <verified_name/> + <profile v='2'/>. */
export declare const buildBusinessQueryElement: (profileVersion?: string) => BinaryNode;
/** User element: a <user> wrapping <business> with the recorded serial/tag children when present. */
export declare const buildBusinessUserElement: (user: {
    jid: string;
    verifiedNameSerial?: string;
    profileTag?: string;
}) => BinaryNode;
/** Parse one <user>'s <business> answer into the recorded result shape. */
export declare const parseBusinessUser: (user: BinaryNode | undefined) => BusinessInfo;
export interface SidelistInfo {
    type?: string;
}
/** Query element: <sidelist addressing_mode='lid'/> (LID addressing is the recorded default). */
export declare const buildSidelistQueryElement: (lidAddressing?: boolean) => BinaryNode;
/** User element for a sidelist deletion: a <user> wrapping <sidelist type='delete'/>. */
export declare const buildSidelistDeleteUserElement: (jid: string) => BinaryNode;
/** Parse one <user>'s sidelist answer; both the `sidelist` and `side_list` tags are recorded. */
export declare const parseSidelistUser: (user: BinaryNode | undefined) => SidelistInfo;
/** The recorded USync feature names, in donor order. */
export declare const USYNC_FEATURES: readonly string[];
/** Query element: <feature> with one child element per recorded feature. */
export declare const buildFeatureQueryElement: (features?: readonly string[]) => BinaryNode;
export interface FeatureInfo {
    features: Record<string, string>;
    errorCode?: string;
    errorText?: string;
}
/**
 * Parse one <user>'s <feature> answer into the recorded { feature: value } map (or the error shape).
 * HB-982 addendum 128: the walk ran over the raw content array
 * with no examined budget and no binding to the recorded feature
 * set — 20.000 arbitrary tags surfaced as features and a revoked
 * content proxy threw raw out of a parser contracted to
 * service/invalid-response. The walk runs through the guarded
 * child iterator under a budget, only recorded feature tags
 * surface (first copy wins), and values and error text take the
 * length cap.
 */
export declare const parseFeatureUser: (user: BinaryNode | undefined) => FeatureInfo;
//# sourceMappingURL=usync-protocols.d.ts.map