import type { Credentials } from '../kernel/session/creds.js';
import type { AppVersionData, ClientPayloadData } from '../kernel/session/proto.js';
export interface ClientPayloadOptions {
    /**
     * Sent as the `passive` field. Defaults by mode: true for a login
     * payload (registered identity), false for a registration payload.
     */
    passive?: boolean;
    /**
     * Application version sent as userAgent.appVersion. The client
     * injects the resolved latest wire version here at connect time;
     * an explicit host pin wins over that resolution. When nobody
     * supplies a version, the bundled floor version is used so the
     * payload always carries one.
     */
    appVersion?: AppVersionData;
    /** userAgent.platform. Default 14 (web). */
    platform?: number;
    /** userAgent.mcc. Default '000'. */
    mcc?: string;
    /** userAgent.mnc. Default '000'. */
    mnc?: string;
    /** userAgent.osVersion. Default '0.1'. */
    osVersion?: string;
    /** userAgent.manufacturer — omitted unless the caller states it. */
    manufacturer?: string;
    /** userAgent.device. Default 'Desktop'. */
    device?: string;
    /** userAgent.osBuildNumber. Default '0.1'. */
    osBuildNumber?: string;
    /** userAgent.phoneId — omitted unless the caller states it. */
    phoneId?: string;
    /** userAgent.releaseChannel. Default 0 (release). */
    releaseChannel?: number;
    /** userAgent.localeLanguageIso6391. Default 'en'. */
    localeLanguageIso6391?: string;
    /**
     * userAgent.localeCountryIso31661Alpha2. Omitted from the
     * payload unless the caller states it (HB-1035 addendum 14:
     * the recorded healthy flow carries the configured country
     * only — an invented default country misstates the
     * companion's locale profile at login).
     */
    countryCode?: string;
    /**
     * webInfo.webSubPlatform. Default: WIN_HYBRID (3) when
     * syncFullHistory is on, WEB_BROWSER (0) when it is off.
     * An explicit pin always wins.
     */
    webSubPlatform?: number;
    /** connectType. Default 1 (WIFI_UNKNOWN). */
    connectType?: number;
    /** connectReason. Default 1 (USER_ACTIVATED). */
    connectReason?: number;
    /**
     * pushName (login payloads only). Sent only when the caller
     * states it (HB-1035 addendum 14: the recorded healthy flow
     * takes pushName from configuration alone — the stored
     * identity name is not a payload source).
     */
    pushName?: string;
    /**
     * Whether this companion syncs the full history (HB-1035
     * addendum 14). Default true, the healthy companion
     * default: it drives the hybrid webSubPlatform above and
     * deviceProps.requireFullSync below, the two payload
     * fields that declare a full-sync companion to the server
     * at login. Set false only for a deliberately
     * limited-sync companion.
     */
    syncFullHistory?: boolean;
    /** deviceProps.os. Default 'Chrome'. */
    devicePropsOs?: string;
    /** deviceProps.platformType. Default 1 (desktop browser). */
    devicePropsPlatformType?: number;
    /** deviceProps.requireFullSync. Default: the syncFullHistory value. An explicit pin always wins. */
    requireFullSync?: boolean;
}
/**
 * The signed pre-key material a registration payload is built from,
 * in the flattened wire shape: the key id, the public key bytes and
 * the signature over them. The client obtains it from the signal
 * provider's own pre-key bundle at handshake time.
 */
export interface RegistrationMaterial {
    signedPreKey: {
        keyId: number;
        publicKey: Uint8Array;
        signature: Uint8Array;
    };
}
/** HB-1004 add. 5/35: copy payload options (appVersion included) out of caller reach, reading each field once. */
export declare const snapshotClientPayloadOptions: (options: ClientPayloadOptions) => ClientPayloadOptions;
/**
 * Compose the ClientPayload for the handshake from credentials plus
 * caller options. Pure: no I/O, no hidden state, same inputs → same
 * payload. `registration` is required when the credentials carry no
 * registered identity yet — including a provisional pairing-code
 * identity, whose `me` the server has never acknowledged (HB-1040):
 * without the signed pre-key material there is no valid registration
 * payload, and composing one anyway is the HB-715 failure mode.
 */
export declare const composeClientPayload: (creds: Credentials, options?: ClientPayloadOptions, registration?: RegistrationMaterial) => ClientPayloadData;
//# sourceMappingURL=payload.d.ts.map