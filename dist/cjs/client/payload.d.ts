import type { Credentials } from '../kernel/session/creds.js';
import type { AppVersionData, ClientPayloadData } from '../kernel/session/proto.js';
export interface ClientPayloadOptions {
    /** Sent as the `passive` field. Default false. */
    passive?: boolean;
    /**
     * Pinned application version, supplied by the caller. There is no
     * built-in default: an invented version string would be a wire claim
     * this library cannot back, so omitting it omits the field.
     */
    appVersion?: AppVersionData;
    /** userAgent.platform — only ever sent when the caller states it explicitly. */
    platform?: number;
    /** userAgent.mcc — only ever sent when the caller states it explicitly. */
    mcc?: string;
    /** userAgent.mnc — only ever sent when the caller states it explicitly. */
    mnc?: string;
    /** userAgent.osVersion — only ever sent when the caller states it explicitly. */
    osVersion?: string;
    /** userAgent.manufacturer — only ever sent when the caller states it explicitly. */
    manufacturer?: string;
    /** userAgent.device — only ever sent when the caller states it explicitly. */
    device?: string;
    /** userAgent.osBuildNumber — only ever sent when the caller states it explicitly. */
    osBuildNumber?: string;
    /** webInfo.webSubPlatform — only ever sent when the caller states it explicitly. */
    webSubPlatform?: number;
}
/**
 * Compose the ClientPayload for the handshake from credentials plus
 * caller options. Pure: no I/O, no hidden state, same inputs → same
 * payload.
 */
export declare const composeClientPayload: (creds: Credentials, options?: ClientPayloadOptions) => ClientPayloadData;
//# sourceMappingURL=payload.d.ts.map