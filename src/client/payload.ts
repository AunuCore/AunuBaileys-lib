// ClientPayload composition for the final handshake flight.
//
// The composed layout is the wire layout recorded in
// spec/noise-session.md Bagian 6 (HB-715): username = 1, passive = 3,
// userAgent = 5, webInfo = 6 (webSubPlatform = 4), pushName = 7,
// connectType = 12, connectReason = 13, device = 18,
// devicePairingData = 19, pull = 33, lidDbMigrated = 41.
//
// Two composition modes, mirroring the reference client semantics:
//   - Registered identity (creds.me present and no provisional
//     pairing marker beside it): a LOGIN payload — passive/pull
//     default true, username and device come from the identity
//     id, lidDbMigrated is sent false, no pairing data. A `me`
//     carrying a provisional pairing marker is a placeholder the
//     server has never acknowledged, so it composes as
//     unregistered (HB-1040).
//   - Unregistered identity: a REGISTRATION payload — passive/pull
//     default false and devicePairingData is composed from the
//     credentials plus the current signed pre-key, which the caller
//     (the client) supplies from the signal provider. Registration
//     without that material is impossible on the wire, so a missing or
//     malformed bundle fails with a structured error instead of
//     silently emitting a payload the server decodes as empty.
//
// HB-1035 addendum 14 (facet 7): the defaults below are aligned
// field-by-field with the recorded healthy companion payload
// (spec/noise-session.md Bagian 6). A payload declaring a
// limited-sync companion profile — webSubPlatform WEB_BROWSER
// with requireFullSync false — plausibly makes the server
// classify the session as non-syncing at login: no initial
// history/app-state sync, no offline preview or dirty marks,
// and a close at the establishment deadline. syncFullHistory
// therefore defaults true (the healthy companion default) and
// drives both the hybrid webSubPlatform and requireFullSync.
//
// The userAgent is always composed: the wire schema expects it, and a
// payload without it is another silent-empty failure mode. Values the
// caller does not pin fall back to the recorded wire defaults below —
// including the application version, which falls back to the bundled
// floor version (src/client/wa-version.ts); the client normally
// injects the freshly resolved latest version as appVersion before
// composing, and an explicit host pin always wins.

import { createHash } from 'node:crypto'

import { parseJid } from '../kernel/codec/jid.js'
import { safeStringify, SessionError } from '../kernel/errors.js'
import { hasLoneSurrogate, sliceWellFormed } from '../kernel/safe-render.js'
import type { Credentials } from '../kernel/session/creds.js'
import { hasProvisionalPairingMarkers } from '../kernel/session/pairing-code.js'
import { isLowOrderCurvePoint } from '../signal/signal-store.js'
import type { AppVersionData, ClientPayloadData, DevicePropsData } from '../kernel/session/proto.js'
import { BUNDLED_WA_VERSION } from './wa-version.js'

// HB-1004 addenda 247/248: shape probes must survive a revoked
// Proxy — `Array.isArray` and `instanceof` run the proxy's
// getPrototypeOf trap, which throws a raw TypeError once the
// proxy is revoked, replacing this boundary's structured
// refusal. A value that cannot answer its own shape is simply
// not that shape.
const isArrayValue = (value: unknown): value is unknown[] => {
	try {
		return Array.isArray(value)
	} catch {
		return false
	}
}

const isByteArray = (value: unknown): value is Uint8Array => {
	try {
		return value instanceof Uint8Array
	} catch {
		return false
	}
}

// HB-1004 addendum 134: read one host-supplied credentials field,
// converting a throwing getter into the structured bad-credentials
// refusal instead of letting the raw host throw escape.
const hostRead = <T>(read: () => T): T => {
	try {
		return read()
	} catch {
		throw new SessionError('bad-credentials', 'credentials could not be read (an accessor threw)')
	}
}

// fix2261 (HB-1035 addendum 64): material carrying a definitive
// refusal field — acknowledged:false or a non-empty error — is
// a failed read in record form, however lawful the credentials
// beside it look; composing over it ran a login/registration
// on values their own source declared failed. Only those
// definitive fields judge, matching the session ack predicate
// (error 0/[] stay no-data); a throwing field getter takes the
// caller's structured refusal through hostRead.
const hasDefinitiveRefusalField = (value: object): boolean => {
	const record = value as Record<string, unknown>
	if (record['acknowledged'] === false) {
		return true
	}

	const error = record['error']
	if (error === undefined || error === null || error === false || error === '') {
		return false
	}

	if (typeof error === 'object') {
		return !(isArrayValue(error) && (error as unknown[]).length === 0)
	}

	return error !== 0
}

const isDefinitiveMaterial = (value: unknown): boolean =>
	value !== null && typeof value === 'object' && hasDefinitiveRefusalField(value)

const refuseDefinitiveMaterial = (value: unknown, what: string): void => {
	if (hostRead(() => isDefinitiveMaterial(value))) {
		throw new SessionError('bad-credentials', `${what} carries a definitive refusal record`)
	}
}

/** userAgent.platform default: the web client platform code on the wire. */
const DEFAULT_PLATFORM = 14
/** userAgent.releaseChannel default: the release channel code on the wire. */
const DEFAULT_RELEASE_CHANNEL = 0
/**
 * webInfo.webSubPlatform codes (wire facts, recorded in
 * spec/noise-session.md Bagian 6): WEB_BROWSER = 0,
 * APP_STORE = 1, DARWIN = 2, WIN_HYBRID = 3, MAC_HYBRID = 4.
 * A full-sync desktop companion declares a hybrid code; the
 * default hybrid here is WIN_HYBRID, matching the recorded
 * healthy flow for this client's Desktop/Chrome profile. A
 * host on another desktop platform pins webSubPlatform
 * explicitly (DARWIN/MAC_HYBRID).
 */
const WEB_SUB_PLATFORM_WEB_BROWSER = 0
const WEB_SUB_PLATFORM_WIN_HYBRID = 3
/** connectType default: WIFI_UNKNOWN on the wire. */
const DEFAULT_CONNECT_TYPE = 1
/** connectReason default: USER_ACTIVATED on the wire. */
const DEFAULT_CONNECT_REASON = 1
/** The signed pre-key type byte that prefixes every key bundle on the wire. */
const KEY_TYPE_BYTE = 5
/** deviceProps.platformType default: the desktop browser code on the wire. */
const DEFAULT_DEVICE_PROPS_PLATFORM_TYPE = 1
/** deviceProps.version: the companion device-props version on the wire. */
const DEVICE_PROPS_VERSION: AppVersionData = { primary: 10, secondary: 15, tertiary: 7 }

export interface ClientPayloadOptions {
	/**
	 * Sent as the `passive` field. Defaults by mode: true for a login
	 * payload (registered identity), false for a registration payload.
	 */
	passive?: boolean
	/**
	 * Application version sent as userAgent.appVersion. The client
	 * injects the resolved latest wire version here at connect time;
	 * an explicit host pin wins over that resolution. When nobody
	 * supplies a version, the bundled floor version is used so the
	 * payload always carries one.
	 */
	appVersion?: AppVersionData
	/** userAgent.platform. Default 14 (web). */
	platform?: number
	/** userAgent.mcc. Default '000'. */
	mcc?: string
	/** userAgent.mnc. Default '000'. */
	mnc?: string
	/** userAgent.osVersion. Default '0.1'. */
	osVersion?: string
	/** userAgent.manufacturer — omitted unless the caller states it. */
	manufacturer?: string
	/** userAgent.device. Default 'Desktop'. */
	device?: string
	/** userAgent.osBuildNumber. Default '0.1'. */
	osBuildNumber?: string
	/** userAgent.phoneId — omitted unless the caller states it. */
	phoneId?: string
	/** userAgent.releaseChannel. Default 0 (release). */
	releaseChannel?: number
	/** userAgent.localeLanguageIso6391. Default 'en'. */
	localeLanguageIso6391?: string
	/**
	 * userAgent.localeCountryIso31661Alpha2. Omitted from the
	 * payload unless the caller states it (HB-1035 addendum 14:
	 * the recorded healthy flow carries the configured country
	 * only — an invented default country misstates the
	 * companion's locale profile at login).
	 */
	countryCode?: string
	/**
	 * webInfo.webSubPlatform. Default: WIN_HYBRID (3) when
	 * syncFullHistory is on, WEB_BROWSER (0) when it is off.
	 * An explicit pin always wins.
	 */
	webSubPlatform?: number
	/** connectType. Default 1 (WIFI_UNKNOWN). */
	connectType?: number
	/** connectReason. Default 1 (USER_ACTIVATED). */
	connectReason?: number
	/**
	 * pushName (login payloads only). Sent only when the caller
	 * states it (HB-1035 addendum 14: the recorded healthy flow
	 * takes pushName from configuration alone — the stored
	 * identity name is not a payload source).
	 */
	pushName?: string
	/**
	 * Whether this companion syncs the full history (HB-1035
	 * addendum 14). Default true, the healthy companion
	 * default: it drives the hybrid webSubPlatform above and
	 * deviceProps.requireFullSync below, the two payload
	 * fields that declare a full-sync companion to the server
	 * at login. Set false only for a deliberately
	 * limited-sync companion.
	 */
	syncFullHistory?: boolean
	/** deviceProps.os. Default 'Chrome'. */
	devicePropsOs?: string
	/** deviceProps.platformType. Default 1 (desktop browser). */
	devicePropsPlatformType?: number
	/** deviceProps.requireFullSync. Default: the syncFullHistory value. An explicit pin always wins. */
	requireFullSync?: boolean
}

/**
 * The signed pre-key material a registration payload is built from,
 * in the flattened wire shape: the key id, the public key bytes and
 * the signature over them. The client obtains it from the signal
 * provider's own pre-key bundle at handshake time.
 */
export interface RegistrationMaterial {
	signedPreKey: { keyId: number; publicKey: Uint8Array; signature: Uint8Array }
}

// HB-729 addendum 23: a typo'd payload-option key (`webSubPlatfor`)
// used to drop silently and the payload declared the default
// profile instead of the host's pin. Unknown keys refuse up
// front with this surface's structured verdict; the enumeration
// itself is guarded against a throwing ownKeys trap.
const PAYLOAD_OPTION_KEYS = new Set([
	'passive',
	'appVersion',
	'platform',
	'mcc',
	'mnc',
	'osVersion',
	'manufacturer',
	'device',
	'osBuildNumber',
	'phoneId',
	'releaseChannel',
	'localeLanguageIso6391',
	'countryCode',
	'webSubPlatform',
	'connectType',
	'connectReason',
	'pushName',
	'syncFullHistory',
	'devicePropsOs',
	'devicePropsPlatformType',
	'requireFullSync'
])
const APP_VERSION_KEYS = new Set(['primary', 'secondary', 'tertiary', 'quaternary', 'quinary'])

const rejectUnknownPayloadKeys = (record: Record<string, unknown>, known: ReadonlySet<string>, what: string): void => {
	let keys: string[]
	try {
		keys = Object.keys(record)
	} catch {
		throw new SessionError('bad-client-payload-options', `${what} could not be read (an accessor threw)`)
	}

	if (keys.length > 64) {
		throw new SessionError('bad-client-payload-options', `${what} carries too many keys`)
	}

	for (const key of keys) {
		if (!known.has(key)) {
			throw new SessionError('bad-client-payload-options', `${what} received an unrecognised key: ${sliceWellFormed(key, 512)}`, { key: sliceWellFormed(key, 512) })
		}
	}
}

/** HB-1004 addendum 127: one payload-options field read, converting a throwing getter into the structured payload-options refusal. */
const optRead = <T>(read: () => T): T => {
	try {
		return read()
	} catch {
		throw new SessionError('bad-client-payload-options', 'client payload options could not be read (an accessor threw)')
	}
}

/** HB-1004 add. 5/35: copy payload options (appVersion included) out of caller reach, reading each field once. */
export const snapshotClientPayloadOptions = (options: ClientPayloadOptions): ClientPayloadOptions => {
	// HB-975 addendum 29: only an omitted options value defaults —
	// a present null/array/non-object silently became the default
	// payload identity.
	if (options !== undefined && (options === null || typeof options !== 'object' || isArrayValue(options))) {
		throw new SessionError('bad-client-payload-options', 'client payload options must be an object when supplied')
	}

	const raw: ClientPayloadOptions = options ?? {}
	if (options !== undefined) {
		rejectUnknownPayloadKeys(raw as Record<string, unknown>, PAYLOAD_OPTION_KEYS, 'client payload options')
	}

	const appVersionRaw = optRead(() => raw.appVersion)
	if (appVersionRaw !== undefined && (typeof appVersionRaw !== 'object' || appVersionRaw === null || isArrayValue(appVersionRaw))) {
		throw new SessionError('bad-client-payload-options', 'appVersion must be an object with primary, secondary and tertiary parts')
	}

	let appVersion = appVersionRaw
	if (appVersionRaw && typeof appVersionRaw === 'object') {
		rejectUnknownPayloadKeys(appVersionRaw as unknown as Record<string, unknown>, APP_VERSION_KEYS, 'appVersion')
		const primary = optRead(() => appVersionRaw.primary)
		const secondary = optRead(() => appVersionRaw.secondary)
		const tertiary = optRead(() => appVersionRaw.tertiary)
		const quaternary = optRead(() => appVersionRaw.quaternary)
		const quinary = optRead(() => appVersionRaw.quinary)
		appVersion = {
			primary,
			secondary,
			tertiary,
			...(quaternary !== undefined ? { quaternary } : {}),
			...(quinary !== undefined ? { quinary } : {})
		}
	}
	const passive = optRead(() => raw.passive)
	const platform = optRead(() => raw.platform)
	const mcc = optRead(() => raw.mcc)
	const mnc = optRead(() => raw.mnc)
	const osVersion = optRead(() => raw.osVersion)
	const manufacturer = optRead(() => raw.manufacturer)
	const device = optRead(() => raw.device)
	const osBuildNumber = optRead(() => raw.osBuildNumber)
	const phoneId = optRead(() => raw.phoneId)
	const releaseChannel = optRead(() => raw.releaseChannel)
	const localeLanguageIso6391 = optRead(() => raw.localeLanguageIso6391)
	const countryCode = optRead(() => raw.countryCode)
	const webSubPlatform = optRead(() => raw.webSubPlatform)
	const connectType = optRead(() => raw.connectType)
	const connectReason = optRead(() => raw.connectReason)
	const pushName = optRead(() => raw.pushName)
	const syncFullHistory = optRead(() => raw.syncFullHistory)
	const devicePropsOs = optRead(() => raw.devicePropsOs)
	const devicePropsPlatformType = optRead(() => raw.devicePropsPlatformType)
	const requireFullSync = optRead(() => raw.requireFullSync)
	// HB-982 addendum 143: the snapshot validates VALUES with
	// the composer's own validators, not only the key set. A
	// permanently invalid option (platform -1, a blank mcc, a
	// non-boolean passive) used to snapshot cleanly at
	// construction and fail only inside the handshake — after
	// the transport connected — so permanent config burned
	// pairing attempts into failed+cooldown on every
	// reconnect. The snapshot is the construction boundary
	// (createClient snapshots here), so the refusal lands
	// before any connect attempt exists. composeClientPayload
	// re-validates the same fields on its own snapshot; the
	// verdicts are identical by construction.
	if (appVersion !== undefined) {
		requireVersionPart(appVersion.primary, 'primary')
		requireVersionPart(appVersion.secondary, 'secondary')
		requireVersionPart(appVersion.tertiary, 'tertiary')
		if (appVersion.quaternary !== undefined) {
			requireVersionPart(appVersion.quaternary, 'quaternary')
		}

		if (appVersion.quinary !== undefined) {
			requireVersionPart(appVersion.quinary, 'quinary')
		}
	}

	if (passive !== undefined && typeof passive !== 'boolean') {
		throw new SessionError('bad-client-payload-options', `passive must be a boolean, got ${typeof passive}`)
	}

	if (syncFullHistory !== undefined && typeof syncFullHistory !== 'boolean') {
		throw new SessionError('bad-client-payload-options', `syncFullHistory must be a boolean, got ${typeof syncFullHistory}`)
	}

	if (requireFullSync !== undefined && typeof requireFullSync !== 'boolean') {
		throw new SessionError('bad-client-payload-options', `requireFullSync must be a boolean, got ${typeof requireFullSync}`)
	}

	if (platform !== undefined) {
		requireEnumCode(platform, 'platform', PLATFORM_CODES)
	}

	if (releaseChannel !== undefined) {
		requireEnumCode(releaseChannel, 'releaseChannel', RELEASE_CHANNEL_CODES)
	}

	if (webSubPlatform !== undefined) {
		requireEnumCode(webSubPlatform, 'webSubPlatform', WEB_SUB_PLATFORM_CODES)
	}

	if (connectType !== undefined) {
		requireEnumCode(connectType, 'connectType', CONNECT_TYPE_CODES)
	}

	if (connectReason !== undefined) {
		requireEnumCode(connectReason, 'connectReason', CONNECT_REASON_CODES)
	}

	if (devicePropsPlatformType !== undefined) {
		requireEnumCode(devicePropsPlatformType, 'devicePropsPlatformType', DEVICE_PROPS_PLATFORM_TYPE_CODES)
	}

	if (mcc !== undefined) {
		requireStringField(mcc, 'mcc')
	}

	if (mnc !== undefined) {
		requireStringField(mnc, 'mnc')
	}

	if (osVersion !== undefined) {
		requireStringField(osVersion, 'osVersion')
	}

	if (manufacturer !== undefined) {
		requireStringField(manufacturer, 'manufacturer')
	}

	if (device !== undefined) {
		requireStringField(device, 'device')
	}

	if (osBuildNumber !== undefined) {
		requireStringField(osBuildNumber, 'osBuildNumber')
	}

	if (phoneId !== undefined) {
		requireStringField(phoneId, 'phoneId')
	}

	if (localeLanguageIso6391 !== undefined) {
		requireStringField(localeLanguageIso6391, 'localeLanguageIso6391')
	}

	if (countryCode !== undefined) {
		requireStringField(countryCode, 'countryCode')
	}

	if (devicePropsOs !== undefined) {
		requireStringField(devicePropsOs, 'devicePropsOs')
	}

	if (pushName !== undefined) {
		requireStringField(pushName, 'pushName', MAX_PUSH_NAME_LENGTH)
	}

	return {
		...(appVersion !== undefined ? { appVersion } : {}),
		...(passive !== undefined ? { passive } : {}),
		...(platform !== undefined ? { platform } : {}),
		...(mcc !== undefined ? { mcc } : {}),
		...(mnc !== undefined ? { mnc } : {}),
		...(osVersion !== undefined ? { osVersion } : {}),
		...(manufacturer !== undefined ? { manufacturer } : {}),
		...(device !== undefined ? { device } : {}),
		...(osBuildNumber !== undefined ? { osBuildNumber } : {}),
		...(phoneId !== undefined ? { phoneId } : {}),
		...(releaseChannel !== undefined ? { releaseChannel } : {}),
		...(localeLanguageIso6391 !== undefined ? { localeLanguageIso6391 } : {}),
		...(countryCode !== undefined ? { countryCode } : {}),
		...(webSubPlatform !== undefined ? { webSubPlatform } : {}),
		...(connectType !== undefined ? { connectType } : {}),
		...(connectReason !== undefined ? { connectReason } : {}),
		...(pushName !== undefined ? { pushName } : {}),
		...(syncFullHistory !== undefined ? { syncFullHistory } : {}),
		...(devicePropsOs !== undefined ? { devicePropsOs } : {}),
		...(devicePropsPlatformType !== undefined ? { devicePropsPlatformType } : {}),
		...(requireFullSync !== undefined ? { requireFullSync } : {})
	}
}

const requireVersionPart = (value: number, label: string): number => {
	if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
		throw new SessionError('bad-client-payload-options', `appVersion.${label} must be an integer in [0, 4294967295], got ${sliceWellFormed(safeStringify(value), 512)}`)
	}

	return value
}

/**
 * HB-982 addendum 147: the payload's enum fields take their
 * recorded wire domains, not the whole uint32 range — a
 * webSubPlatform of 999 composed straight onto the wire,
 * where the server meets a login payload carrying an enum
 * value outside the donor table and rejects (or flags) the
 * session for a reason the client cannot diagnose. Each
 * field refuses values outside its explicit domain at the
 * composition boundary. Domains are the recorded donor
 * tables: webSubPlatform 0..4 (spec/noise-session.md
 * Bagian 6), platform 0..14 (WEB = 14, HB-715),
 * releaseChannel RELEASE/BETA/ALPHA, connectType
 * UNKNOWN/WIFI_UNKNOWN/CELLULAR_UNKNOWN/WIFI/CELLULAR,
 * connectReason UNKNOWN/USER_ACTIVATED/SCHEDULED/PUSH, and
 * deviceProps platformType 0..21.
 */
const codeRange = (max: number): ReadonlySet<number> => new Set(Array.from({ length: max + 1 }, (_unused, index) => index))

const PLATFORM_CODES = codeRange(14)
const RELEASE_CHANNEL_CODES = codeRange(2)
const WEB_SUB_PLATFORM_CODES = codeRange(4)
const CONNECT_TYPE_CODES = codeRange(4)
const CONNECT_REASON_CODES = codeRange(3)
const DEVICE_PROPS_PLATFORM_TYPE_CODES = codeRange(21)

const requireEnumCode = (value: number, label: string, domain: ReadonlySet<number>): number => {
	if (!Number.isInteger(value) || !domain.has(value)) {
		throw new SessionError(
			'bad-client-payload-options',
			`${label} must be one of the recorded wire codes [${[...domain].join(', ')}], got ${sliceWellFormed(safeStringify(value), 512)}`
		)
	}

	return value
}

/** Local bound on one handshake string field; pushName (a display name) gets the wider bound below. */
const MAX_PAYLOAD_STRING_LENGTH = 256
const MAX_PUSH_NAME_LENGTH = 1024

const requireStringField = (value: string, label: string, maxLength = MAX_PAYLOAD_STRING_LENGTH): string => {
	if (typeof value !== 'string') {
		throw new SessionError('bad-client-payload-options', `${label} must be a string, got ${typeof value}`)
	}

	// HB-1018 add. 12: an explicitly supplied blank field is not a
	// value — it used to ride into the handshake payload verbatim
	// (mcc/device/pushName/locale ' ' or ''), where the defaults
	// exist precisely because the wire expects real strings. Omit
	// the option to get the default; a blank one is refused.
	if (value.trim().length === 0) {
		throw new SessionError('bad-client-payload-options', `${label} must be a non-empty string`)
	}

	// HB-1018 addendum 34/42: control, C1, bidi and zero-width
	// characters are not handshake field content either — a
	// newline/NUL/DEL (or an invisible override) rode verbatim
	// into the payload. Interior spaces stay legitimate display
	// text (pushName), so only the invisible class is refused.
	if (/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value)) {
		throw new SessionError('bad-client-payload-options', `${label} must not carry control or invisible characters`)
	}

	// HB-982 addendum 34: the field is length-capped too — a
	// 100,000-character mcc/device/pushName rode into the
	// handshake payload verbatim.
	if (value.length > maxLength) {
		throw new SessionError('bad-client-payload-options', `${label} must fit the ${maxLength}-character cap`, {
			length: value.length
		})
	}

	return value
}

/**
 * Key material has exact wire lengths (HB-945): both public keys
 * ride the login payload in the 33-byte type-prefixed form
 * (HB-1035 addendum 20), and the signed pre-key signature is 64 bytes —
 * the same lengths the store-load boundary and the client's own
 * pre-key bundle validation enforce. A hand-assembled credentials
 * object with a wrong-length key used to compose a payload the
 * server rejected opaquely mid-handshake; refuse it here with a
 * structured error instead.
 */
// HB-1004 addendum 72: measure key material through the intrinsic
// TypedArray getter — an own-property `length` shadow claiming 32
// for a 1-byte view passed the exact-length gate, and Buffer.from
// then copied bytes from outside the view.
const typedArrayByteLength = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(Uint8Array).prototype as object,
	'byteLength'
)?.get as ((this: Uint8Array) => number) | undefined

// HB-1004 addendum 187: the intrinsic getter throws a raw
// TypeError on a Proxy-wrapped view — measure defensively so an
// unmeasurable view takes the structured refusal below, and copy
// per index, never through the view's own members (a throwing
// shadow escaped raw from the composer; addendum 302).
const intrinsicByteLength = (bytes: Uint8Array): number => {
	try {
		return typedArrayByteLength ? typedArrayByteLength.call(bytes) : bytes.byteLength
	} catch {
		return -1
	}
}

const requireKeyBytes = (value: Uint8Array, label: string, lengths: readonly number[]): Uint8Array => {
	// fix2261: key/signature bytes carrying a definitive
	// refusal field refuse like the records above them.
	refuseDefinitiveMaterial(value, label)
	// HB-1004 addendum 248: the instanceof gate itself is
	// guarded — a revoked view threw raw here, replacing the
	// structured bad-credentials verdict the gate produces.
	const byteLength = isByteArray(value) ? intrinsicByteLength(value) : -1
	if (!isByteArray(value) || !lengths.includes(byteLength)) {
		throw new SessionError('bad-credentials', `${label} must be a Uint8Array of ${lengths.join(' or ')} bytes, got ${isByteArray(value) ? `${byteLength} bytes` : typeof value}`)
	}

	// HB-1004 add. 53: copy the key material into the payload — the
	// caller's array handed over live let a post-compose mutation
	// rewrite eIdent/eSkeyVal/eSkeySig before the handshake read
	// them.
	// HB-1004 addendum 302: the copy is per-index into an
	// owned allocation — the intrinsic subarray builds its
	// result through Symbol.species, and a fabricating
	// species silently substituted foreign key bytes for
	// the measured view (the creds copyBytes shape).
	const copy = Buffer.alloc(byteLength)
	for (let index = 0; index < byteLength; index += 1) {
		copy[index] = value[index] as number
	}

	// HB-945 addendum 1: a 33-byte public key is the prefixed
	// form only when byte 0 is the 0x05 type byte — any other
	// leading byte composed into the payload as a key no peer
	// can parse. Judged on the copy, never a live host read.
	if (byteLength === 33 && copy[0] !== 0x05) {
		throw new SessionError('bad-credentials', `${label} must be a 32-byte key or a 33-byte key carrying the 0x05 type prefix`)
	}

	return copy
}

/**
 * HB-1035 addendum 14: the pairing fields eIdent/eSkeyVal carry
 * the RAW 32-byte public key on the wire. The signal provider
 * hands public keys in the 33-byte type-prefixed form, and the
 * composer used to copy that form verbatim into eSkeyVal — a
 * mis-shaped pairing field the server reads as a different key
 * than the one the signature covers. Normalize the prefixed
 * form to its 32 raw bytes here, at the one composition point.
 */
// HB-1035 addendum 20: the login wire form of both public keys is
// the 33-byte type-prefixed form (0x05 || raw32) — the form the
// recorded healthy flow carries and the form libsignal expects
// ("Expected pubkey of length 33"). Stripping the prefix to raw32
// (addendum 15) made the server close the session 0.3s after open,
// before any success stanza (diag.7 field capture, Dec 14 2026),
// while the 33-byte form had drawn success in every earlier diag.
// Accept either provider form and always emit the prefixed form.
const requirePrefixedPublicKey = (value: Uint8Array, label: string): Uint8Array => {
	const key = requireKeyBytes(value, label, [32, 33])
	// HB-945 addendum 2: shape is not point validity — an
	// all-zero or small-order u-coordinate passed the length
	// and prefix gates and composed into eIdent/eSkeyVal as
	// an identity no peer can use, while the creds boundary
	// refuses the same material. Judge the point on the
	// intrinsic copy, with the tree's one low-order probe.
	const rawPoint = key.length === 33 ? key.subarray(1) : key
	if (isLowOrderCurvePoint(rawPoint)) {
		throw new SessionError('bad-credentials', `${label} is an all-zero or low-order curve point, not a usable public key`)
	}
	if (key.length === 33) {
		if (key[0] !== 0x05) {
			throw new SessionError('bad-credentials', `${label} carries a 33-byte public key without the 0x05 type prefix`)
		}

		return key
	}

	const prefixed = new Uint8Array(33)
	prefixed[0] = 0x05
	prefixed.set(key, 1)
	return prefixed
}

/**
 * The numeric user part of an identity id: the substring before the first
 * ':' (device separator) or '@' (domain separator), but only when it is
 * purely digits and fits a safe integer. Anything else yields undefined —
 * the username field is then omitted, never fabricated.
 */
const numericUsername = (id: string): number | undefined => {
	const local = id.split(/[:@]/, 1)[0] ?? ''
	if (!/^\d+$/.test(local)) {
		return undefined
	}

	// HB-974 addendum 60: the username is a PHONE number.
	// A LID-domain me.id used to donate its LID digits as
	// the login username (999888@lid composed username
	// 999888), and a phone-domain user outside the E.164
	// shape (6–15 digits, never zero-led: `0@` composed
	// username 0, `5@` username 5) burned pairing budget
	// on a payload no server can accept. Both refuse the
	// compose with bad-credentials instead of riding to
	// the wire.
	const parsed = parseJid(id)
	if (parsed === undefined || (parsed.server !== 's.whatsapp.net' && parsed.server !== 'hosted')) {
		throw new SessionError('bad-credentials', 'credentials.me.id must be a phone-number identity to compose a login payload')
	}

	if (!/^[1-9]\d{5,14}$/.test(local)) {
		throw new SessionError('bad-credentials', 'credentials.me.id user part must be a 6-15 digit phone number to compose a login payload')
	}

	// HB-974 addendum 24: a digit user that does not fit a
	// safe integer cannot ride the payload as a username —
	// omitting the field for a registered identity is the
	// HB-715 silent-failure shape, so refuse the compose
	// instead of returning undefined here.
	const value = Number(local)
	if (!Number.isSafeInteger(value)) {
		throw new SessionError('bad-credentials', 'credentials.me.id user part must fit a safe integer to compose a login payload')
	}

	return value
}

/** The device part of an identity id ("user:device@domain"), when present and numeric. */
const numericDevice = (id: string): number | undefined => {
	const match = /^\d+:(\d+)@/.exec(id)
	if (!match) {
		return undefined
	}

	// HB-974 addendum 24: the widest wire device field is
	// a uint16 — formatJid refuses a device above 65535,
	// and composing one into the payload produced a login
	// the wire form cannot represent.
	// HB-974 addendum 60: device 0 is the primary phone
	// itself — a companion payload never carries it, and
	// `user:0@…` used to compose device 0 verbatim.
	const value = Number(match[1])
	if (!Number.isSafeInteger(value) || value < 1 || value > 0xffff) {
		throw new SessionError('bad-credentials', 'credentials.me.id device part must be within the companion wire range 1..65535')
	}

	return value
}

/** Big-endian fixed-width encoding of a non-negative id, as carried in the registration fields. */
const encodeBigEndian = (value: number, width: number, label: string): Uint8Array => {
	if (!Number.isInteger(value) || value < 0 || value >= 2 ** (8 * width)) {
		throw new SessionError('bad-credentials', `${label} must be an integer in [0, ${2 ** (8 * width) - 1}], got ${sliceWellFormed(safeStringify(value), 512)}`)
	}

	const out = new Uint8Array(width)
	let remaining = value
	for (let index = width - 1; index >= 0; index -= 1) {
		out[index] = remaining & 0xff
		remaining = Math.floor(remaining / 256)
	}

	return out
}

const resolveAppVersion = (options: ClientPayloadOptions): AppVersionData => {
	const appVersion = options.appVersion
	if (appVersion === undefined) {
		return {
			primary: BUNDLED_WA_VERSION[0] ?? 0,
			secondary: BUNDLED_WA_VERSION[1] ?? 0,
			tertiary: BUNDLED_WA_VERSION[2] ?? 0
		}
	}

	if (typeof appVersion !== 'object' || appVersion === null || isArrayValue(appVersion)) {
		throw new SessionError('bad-client-payload-options', 'appVersion must be an object with primary, secondary and tertiary parts')
	}

	const primary = appVersion.primary
	const secondary = appVersion.secondary
	const tertiary = appVersion.tertiary
	const quaternary = appVersion.quaternary
	const quinary = appVersion.quinary
	const version: AppVersionData = {
		primary: requireVersionPart(primary, 'primary'),
		secondary: requireVersionPart(secondary, 'secondary'),
		tertiary: requireVersionPart(tertiary, 'tertiary')
	}
	if (quaternary !== undefined) {
		version.quaternary = requireVersionPart(quaternary, 'quaternary')
	}

	if (quinary !== undefined) {
		version.quinary = requireVersionPart(quinary, 'quinary')
	}

	return version
}

const composeDeviceProps = (opts: ClientPayloadOptions, syncFullHistory: boolean): DevicePropsData => {
	const devicePropsOs = opts.devicePropsOs
	const devicePropsPlatformType = opts.devicePropsPlatformType
	const requireFullSync = opts.requireFullSync
	if (requireFullSync !== undefined && typeof requireFullSync !== 'boolean') {
		throw new SessionError('bad-client-payload-options', `requireFullSync must be a boolean, got ${typeof requireFullSync}`)
	}

	return {
		os: devicePropsOs !== undefined ? requireStringField(devicePropsOs, 'devicePropsOs') : 'Chrome',
		version: { ...DEVICE_PROPS_VERSION },
		platformType:
			devicePropsPlatformType !== undefined
				? requireEnumCode(devicePropsPlatformType, 'devicePropsPlatformType', DEVICE_PROPS_PLATFORM_TYPE_CODES)
				: DEFAULT_DEVICE_PROPS_PLATFORM_TYPE,
		// HB-1035 addendum 14: requireFullSync follows
		// syncFullHistory unless pinned — a full-sync companion
		// that declares requireFullSync false at pairing is
		// classified limited-sync by the server and never
		// receives the initial sync.
		requireFullSync: requireFullSync ?? syncFullHistory,
		historySyncConfig: {
			storageQuotaMb: 10240,
			inlineInitialPayloadInE2EeMsg: true,
			supportCallLogHistory: false,
			supportBotUserAgentChatHistory: true,
			supportCagReactionsAndPolls: true,
			supportBizHostedMsg: true,
			supportRecentSyncChunkMessageCountTuning: true,
			supportHostedGroupMsg: true,
			supportFbidBotChatHistory: true,
			supportMessageAssociation: true,
			supportGroupHistory: false
		}
	}
}

/**
 * Compose the ClientPayload for the handshake from credentials plus
 * caller options. Pure: no I/O, no hidden state, same inputs → same
 * payload. `registration` is required when the credentials carry no
 * registered identity yet — including a provisional pairing-code
 * identity, whose `me` the server has never acknowledged (HB-1040):
 * without the signed pre-key material there is no valid registration
 * payload, and composing one anyway is the HB-715 failure mode.
 */
export const composeClientPayload = (
	creds: Credentials,
	options: ClientPayloadOptions = {},
	registration?: RegistrationMaterial
): ClientPayloadData => {
	// A present-but-invalid options object is refused structurally
	// by the snapshot (HB-975 addendum 29).
	const opts = snapshotClientPayloadOptions(options)
	// The credentials claim to be normalized, but a hand-assembled
	// object from a JS host may not be: validate the shape this
	// composer actually reads — exactly like the store-load boundary
	// (normalizeLoadedCreds) — so malformed input fails with a
	// structured SessionError here instead of a raw TypeError from a
	// dereference or a silently coerced field on the wire.
	if (!creds || typeof creds !== 'object' || isArrayValue(creds)) {
		throw new SessionError('bad-credentials', 'cannot compose a client payload without credentials')
	}

	// fix2261: see the predicate above — the creds record and
	// its nested me/registration material all take the judgement.
	refuseDefinitiveMaterial(creds, 'credentials')
	const meRaw = hostRead(() => creds.me)
	let me: { id: string; name?: string } | undefined
	// HB-975 addendum 70: only an absent me is absent — a
	// present null/falsy me used to compose a registration
	// payload where the creds boundary refuses the same
	// input as bad-credentials.
	if (meRaw !== undefined) {
		if (typeof meRaw !== 'object' || isArrayValue(meRaw)) {
			throw new SessionError('bad-credentials', 'credentials.me.id must be a string')
		}

		refuseDefinitiveMaterial(meRaw, 'credentials.me')
		const meId = hostRead(() => meRaw.id)
		const meName = hostRead(() => meRaw.name)
		// HB-1018 add. 12: same identity rule as the creds boundary
		// (normalizeCredentials) — whitespace is not an identity.
		// A blank me.id used to compose a payload with the username
		// silently missing instead of failing here.
		// HB-1018 addendum 32: the domain binds at this boundary
		// too — a hand-assembled credentials object naming a
		// group or foreign-domain id composed a login payload
		// harvesting a username from the ghost domain.
		const parsedMeId = typeof meId === 'string' ? parseJid(meId) : undefined
		if (
			typeof meId !== 'string' ||
			meId.trim().length === 0 ||
			/\s/.test(meId) ||
			parsedMeId === undefined ||
			// HB-1027 addendum 7: the canonical identity
			// spelling the creds boundary enforces — a
			// leading-zero user part composed username 123
			// for an identity normalizeCredentials refuses.
			!/^(?:0|[1-9]\d*)$/.test(parsedMeId.user) ||
			// HB-974 addendum 60: a phone-domain user binds
			// to the E.164 shape at this boundary too —
			// `0@…` and `5@…` composed usernames 0 and 5
			// and burned pairing budget on payloads no
			// server accepts, instead of the
			// bad-credentials refusal the creds boundary
			// gives the same identity.
			((parsedMeId.server === 's.whatsapp.net' || parsedMeId.server === 'hosted') &&
				!/^[1-9]\d{5,14}$/.test(parsedMeId.user)) ||
			// HB-974 addendum 24: the numeric domain binds at
			// this boundary like the creds boundary — a
			// device above the uint16 wire range or a user
			// that does not fit a safe integer is refused,
			// never composed with the username omitted.
			(parsedMeId.device !== undefined && parsedMeId.device > 0xffff) ||
			!Number.isSafeInteger(Number(parsedMeId.user)) ||
			(parsedMeId.server !== 's.whatsapp.net' &&
				parsedMeId.server !== 'hosted' &&
				parsedMeId.server !== 'lid' &&
				parsedMeId.server !== 'hosted.lid')
		) {
			throw new SessionError('bad-credentials', 'credentials.me.id must be a user JID with a digit user part')
		}

		if (meName !== undefined && typeof meName !== 'string') {
			throw new SessionError('bad-credentials', `credentials.me.name must be a string, got ${typeof meName}`)
		}

		// HB-1018 addendum 65: a lone-surrogate name rode
		// verbatim into pushName. The creds boundary refuses
		// it, so a hand-assembled credentials object carrying
		// one is refused here too, not composed.
		if (typeof meName === 'string' && hasLoneSurrogate(meName)) {
			throw new SessionError('bad-credentials', 'credentials.me.name must be well-formed text')
		}

		// A blank stored name counts as no name (the creds boundary
		// accepts it, so refusing here would wedge every connect on
		// stored credentials). The name itself no longer feeds the
		// payload (HB-1035 addendum 14: pushName is caller-stated
		// only); it is validated here for boundary parity alone.
		me = { id: meId, ...(meName !== undefined && meName.trim().length > 0 ? { name: meName } : {}) }
	}

	// HB-1040: a provisional pairing-code identity is a placeholder
	// the server has never acknowledged, so credentials carrying
	// any provisional marker compose as UNREGISTERED even though
	// `me` is present. Reading it as a login made an in-process
	// reconnect during a pending pairing-code pairing handshake
	// with a login payload the server cannot pair against (the
	// load-time cleanup only drops the provisional `me` when
	// creds are re-read from the store, never mid-process). The
	// marker read goes through hostRead like every other
	// host-supplied field here, so a throwing accessor fails
	// structured instead of escaping raw.
	const registeredMe = me !== undefined && !hostRead(() => hasProvisionalPairingMarkers(creds)) ? me : undefined

	const passive = opts.passive
	if (passive !== undefined && typeof passive !== 'boolean') {
		throw new SessionError('bad-client-payload-options', `passive must be a boolean, got ${typeof passive}`)
	}

	// HB-1035 addendum 14: syncFullHistory defaults true (the
	// healthy companion default) and drives the hybrid
	// webSubPlatform and requireFullSync below.
	const syncFullHistory = opts.syncFullHistory
	if (syncFullHistory !== undefined && typeof syncFullHistory !== 'boolean') {
		throw new SessionError('bad-client-payload-options', `syncFullHistory must be a boolean, got ${typeof syncFullHistory}`)
	}

	const fullSync = syncFullHistory ?? true

	const appVersion = resolveAppVersion(opts)
	const userAgent: NonNullable<ClientPayloadData['userAgent']> = {
		platform: opts.platform !== undefined ? requireEnumCode(opts.platform, 'platform', PLATFORM_CODES) : DEFAULT_PLATFORM,
		appVersion,
		mcc: opts.mcc !== undefined ? requireStringField(opts.mcc, 'mcc') : '000',
		mnc: opts.mnc !== undefined ? requireStringField(opts.mnc, 'mnc') : '000',
		osVersion: opts.osVersion !== undefined ? requireStringField(opts.osVersion, 'osVersion') : '0.1',
		device: opts.device !== undefined ? requireStringField(opts.device, 'device') : 'Desktop',
		osBuildNumber: opts.osBuildNumber !== undefined ? requireStringField(opts.osBuildNumber, 'osBuildNumber') : '0.1',
		releaseChannel:
			opts.releaseChannel !== undefined ? requireEnumCode(opts.releaseChannel, 'releaseChannel', RELEASE_CHANNEL_CODES) : DEFAULT_RELEASE_CHANNEL,
		localeLanguageIso6391:
			opts.localeLanguageIso6391 !== undefined ? requireStringField(opts.localeLanguageIso6391, 'localeLanguageIso6391') : 'en'
	}
	// HB-1035 addendum 14: the locale country rides only when
	// the caller states it — the recorded healthy flow carries
	// the configured country alone, never an invented default.
	// HB-1035 addendum 53: the recorded healthy flow's
	// configuration default IS a country ('US' in the donor
	// socket defaults the flight runs on), so the flight
	// always carries localeCountryIso31661Alpha2 while an
	// unstated v3 country composed none — the only structural
	// login-payload difference from the flight (byte-compare,
	// 19 Dec 2026). The default now matches the flight;
	// a stated country still wins.
	userAgent.localeCountryIso31661Alpha2 = opts.countryCode !== undefined ? requireStringField(opts.countryCode, 'countryCode') : 'US'

	if (opts.manufacturer !== undefined) {
		userAgent.manufacturer = requireStringField(opts.manufacturer, 'manufacturer')
	}

	if (opts.phoneId !== undefined) {
		userAgent.phoneId = requireStringField(opts.phoneId, 'phoneId')
	}

	const payload: ClientPayloadData = {
		passive: passive ?? registeredMe !== undefined,
		userAgent,
		webInfo: {
			// HB-1035 addendum 21: webSubPlatform rides every login
			// payload, registered ones included. Presenting
			// WIN_HYBRID (3) for a companion the server holds as a
			// web companion closed the session 0.3s after open,
			// before any success stanza (diag.7 + diag.8 field
			// captures, Dec 14 2026); the WEB_BROWSER (0) form had
			// drawn success in every earlier diag. The sub-platform
			// must match the companion's registered platform, so
			// the default is WEB_BROWSER and a hybrid-registered
			// companion pins 3 explicitly. fullSync still drives
			// requireFullSync at pairing below.
			webSubPlatform:
				opts.webSubPlatform !== undefined
					? requireEnumCode(opts.webSubPlatform, 'webSubPlatform', WEB_SUB_PLATFORM_CODES)
					: WEB_SUB_PLATFORM_WEB_BROWSER
		},
		connectType: opts.connectType !== undefined ? requireEnumCode(opts.connectType, 'connectType', CONNECT_TYPE_CODES) : DEFAULT_CONNECT_TYPE,
		connectReason: opts.connectReason !== undefined ? requireEnumCode(opts.connectReason, 'connectReason', CONNECT_REASON_CODES) : DEFAULT_CONNECT_REASON
	}

	if (registeredMe) {
		const username = numericUsername(registeredMe.id)
		if (username !== undefined) {
			payload.username = username
		}

		const device = numericDevice(registeredMe.id)
		if (device !== undefined) {
			payload.device = device
		}

		// HB-1035 addendum 14: pushName comes from the caller
		// alone — the recorded healthy flow does not fall back
		// to the stored identity name.
		if (opts.pushName !== undefined) {
			payload.pushName = requireStringField(opts.pushName, 'pushName', MAX_PUSH_NAME_LENGTH)
		}

		payload.pull = true
		payload.lidDbMigrated = false
		return payload
	}

	// Registration mode: the pairing material is mandatory. Composing
	// without it would emit a payload the server cannot pair against —
	// the exact silent failure HB-715 documented — so fail loudly.
	const signedPreKeyRaw = hostRead(() => (registration && typeof registration === 'object' && !isArrayValue(registration) ? registration.signedPreKey : undefined))
	if (!registration || typeof registration !== 'object' || isArrayValue(registration) || !signedPreKeyRaw || typeof signedPreKeyRaw !== 'object' || isArrayValue(signedPreKeyRaw)) {
		throw new SessionError(
			'bad-credentials',
			'an unregistered payload requires the signed pre-key registration material (composeClientPayload third argument)'
		)
	}

	refuseDefinitiveMaterial(registration, 'registration material')
	refuseDefinitiveMaterial(signedPreKeyRaw, 'signedPreKey')

	const signedPreKey = hostRead(() => ({
		keyId: signedPreKeyRaw.keyId,
		publicKey: signedPreKeyRaw.publicKey,
		signature: signedPreKeyRaw.signature
	}))
	const registrationId = hostRead(() => creds.registrationId)
	// HB-974 addendum 52: the registrationId takes the creds
	// boundary's 14-bit domain here too — encodeBigEndian's
	// byte-width check alone composed eRegid values (20000,
	// 2^32-1) that normalizeCredentials refuses, so hand-built
	// creds paired against an id no re-normalisation accepts.
	if (!Number.isSafeInteger(registrationId) || registrationId < 0 || registrationId > 16383) {
		throw new SessionError('bad-credentials', `registrationId must be an integer in [0, 16383], got ${sliceWellFormed(safeStringify(registrationId), 512)}`)
	}
	const identityKeyRaw = hostRead(() => creds.identityKey)
	refuseDefinitiveMaterial(identityKeyRaw, 'identityKey')
	const identityPublicKey = hostRead(() => (identityKeyRaw && typeof identityKeyRaw === 'object' && !isArrayValue(identityKeyRaw) ? identityKeyRaw.publicKey : undefined))
	const versionString = `${appVersion.primary}.${appVersion.secondary}.${appVersion.tertiary}`
	payload.pull = false
	payload.devicePairingData = {
		eRegid: encodeBigEndian(registrationId, 4, 'registrationId'),
		eKeytype: Uint8Array.of(KEY_TYPE_BYTE),
		eIdent: requirePrefixedPublicKey(identityPublicKey as Uint8Array, 'identityKey.publicKey'),
		eSkeyId: encodeBigEndian(signedPreKey.keyId, 3, 'signedPreKey.keyId'),
		eSkeyVal: requirePrefixedPublicKey(signedPreKey.publicKey, 'signedPreKey.publicKey'),
		eSkeySig: requireKeyBytes(signedPreKey.signature, 'signedPreKey.signature', [64]),
		buildHash: createHash('md5').update(versionString).digest(),
		deviceProps: composeDeviceProps(opts, fullSync)
	}
	return payload
}
