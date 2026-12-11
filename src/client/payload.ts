// ClientPayload composition for the final handshake flight.
//
// The composed layout is the wire layout recorded in
// spec/noise-session.md Bagian 6 (HB-715): username = 1, passive = 3,
// userAgent = 5, webInfo = 6 (webSubPlatform = 4), pushName = 7,
// connectType = 12, connectReason = 13, device = 18,
// devicePairingData = 19, pull = 33, lidDbMigrated = 41.
//
// Two composition modes, mirroring the reference client semantics:
//   - Registered identity (creds.me present): a LOGIN payload —
//     passive/pull default true, username and device come from the
//     identity id, lidDbMigrated is sent false, no pairing data.
//   - Unregistered identity: a REGISTRATION payload — passive/pull
//     default false and devicePairingData is composed from the
//     credentials plus the current signed pre-key, which the caller
//     (the client) supplies from the signal provider. Registration
//     without that material is impossible on the wire, so a missing or
//     malformed bundle fails with a structured error instead of
//     silently emitting a payload the server decodes as empty.
//
// The userAgent is always composed: the wire schema expects it, and a
// payload without it is another silent-empty failure mode. Values the
// caller does not pin fall back to the recorded wire defaults below —
// including the application version, which falls back to the bundled
// floor version (src/client/wa-version.ts); the client normally
// injects the freshly resolved latest version as appVersion before
// composing, and an explicit host pin always wins.

import { createHash } from 'node:crypto'

import { SessionError } from '../kernel/errors.js'
import type { Credentials } from '../kernel/session/creds.js'
import type { AppVersionData, ClientPayloadData, DevicePropsData } from '../kernel/session/proto.js'
import { BUNDLED_WA_VERSION } from './wa-version.js'

/** userAgent.platform default: the web client platform code on the wire. */
const DEFAULT_PLATFORM = 14
/** userAgent.releaseChannel default: the release channel code on the wire. */
const DEFAULT_RELEASE_CHANNEL = 0
/** webInfo.webSubPlatform default: the web browser code on the wire. */
const DEFAULT_WEB_SUB_PLATFORM = 0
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
	/** userAgent.localeCountryIso31661Alpha2, from this country code option. Default 'ID'. */
	countryCode?: string
	/** webInfo.webSubPlatform. Default 0 (web browser). */
	webSubPlatform?: number
	/** connectType. Default 1 (WIFI_UNKNOWN). */
	connectType?: number
	/** connectReason. Default 1 (USER_ACTIVATED). */
	connectReason?: number
	/** pushName override. Default: the registered identity's name (login only). */
	pushName?: string
	/** deviceProps.os. Default 'Chrome'. */
	devicePropsOs?: string
	/** deviceProps.platformType. Default 1 (desktop browser). */
	devicePropsPlatformType?: number
	/** deviceProps.requireFullSync. Default false. */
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

/** HB-1004 add. 5/35: copy payload options (appVersion included) out of caller reach, reading each field once. */
export const snapshotClientPayloadOptions = (options: ClientPayloadOptions): ClientPayloadOptions => {
	const raw: ClientPayloadOptions = options ?? {}
	const appVersionRaw = raw.appVersion
	let appVersion = appVersionRaw
	if (appVersionRaw && typeof appVersionRaw === 'object') {
		const primary = appVersionRaw.primary
		const secondary = appVersionRaw.secondary
		const tertiary = appVersionRaw.tertiary
		const quaternary = appVersionRaw.quaternary
		const quinary = appVersionRaw.quinary
		appVersion = {
			primary,
			secondary,
			tertiary,
			...(quaternary !== undefined ? { quaternary } : {}),
			...(quinary !== undefined ? { quinary } : {})
		}
	}
	const passive = raw.passive
	const platform = raw.platform
	const mcc = raw.mcc
	const mnc = raw.mnc
	const osVersion = raw.osVersion
	const manufacturer = raw.manufacturer
	const device = raw.device
	const osBuildNumber = raw.osBuildNumber
	const phoneId = raw.phoneId
	const releaseChannel = raw.releaseChannel
	const localeLanguageIso6391 = raw.localeLanguageIso6391
	const countryCode = raw.countryCode
	const webSubPlatform = raw.webSubPlatform
	const connectType = raw.connectType
	const connectReason = raw.connectReason
	const pushName = raw.pushName
	const devicePropsOs = raw.devicePropsOs
	const devicePropsPlatformType = raw.devicePropsPlatformType
	const requireFullSync = raw.requireFullSync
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
		...(devicePropsOs !== undefined ? { devicePropsOs } : {}),
		...(devicePropsPlatformType !== undefined ? { devicePropsPlatformType } : {}),
		...(requireFullSync !== undefined ? { requireFullSync } : {})
	}
}

const requireVersionPart = (value: number, label: string): number => {
	if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
		throw new SessionError('bad-client-payload-options', `appVersion.${label} must be an integer in [0, 4294967295], got ${String(value)}`)
	}

	return value
}

const requireNonNegativeInt = (value: number, label: string): number => {
	if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
		throw new SessionError('bad-client-payload-options', `${label} must be an integer in [0, 4294967295], got ${String(value)}`)
	}

	return value
}

const requireStringField = (value: string, label: string): string => {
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

	return value
}

/**
 * Key material has exact wire lengths (HB-945): the identity public
 * key is 32 bytes, the signed pre-key public key is 32 bytes (33 with
 * its type prefix), and the signed pre-key signature is 64 bytes —
 * the same lengths the store-load boundary and the client's own
 * pre-key bundle validation enforce. A hand-assembled credentials
 * object with a wrong-length key used to compose a payload the
 * server rejected opaquely mid-handshake; refuse it here with a
 * structured error instead.
 */
const requireKeyBytes = (value: Uint8Array, label: string, lengths: readonly number[]): Uint8Array => {
	if (!(value instanceof Uint8Array) || !lengths.includes(value.length)) {
		throw new SessionError('bad-credentials', `${label} must be a Uint8Array of ${lengths.join(' or ')} bytes, got ${value instanceof Uint8Array ? `${value.length} bytes` : typeof value}`)
	}

	// HB-1004 add. 53: copy the key material into the payload — the
	// caller's array handed over live let a post-compose mutation
	// rewrite eIdent/eSkeyVal/eSkeySig before the handshake read
	// them.
	return Buffer.from(value)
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

	const value = Number(local)
	return Number.isSafeInteger(value) ? value : undefined
}

/** The device part of an identity id ("user:device@domain"), when present and numeric. */
const numericDevice = (id: string): number | undefined => {
	const match = /^\d+:(\d+)@/.exec(id)
	if (!match) {
		return undefined
	}

	const value = Number(match[1])
	return Number.isSafeInteger(value) ? value : undefined
}

/** Big-endian fixed-width encoding of a non-negative id, as carried in the registration fields. */
const encodeBigEndian = (value: number, width: number, label: string): Uint8Array => {
	if (!Number.isInteger(value) || value < 0 || value >= 2 ** (8 * width)) {
		throw new SessionError('bad-credentials', `${label} must be an integer in [0, ${2 ** (8 * width) - 1}], got ${String(value)}`)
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

	if (typeof appVersion !== 'object' || appVersion === null) {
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

const composeDeviceProps = (opts: ClientPayloadOptions): DevicePropsData => {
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
				? requireNonNegativeInt(devicePropsPlatformType, 'devicePropsPlatformType')
				: DEFAULT_DEVICE_PROPS_PLATFORM_TYPE,
		requireFullSync: requireFullSync ?? false,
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
 * registered identity yet: without the signed pre-key material there
 * is no valid registration payload, and composing one anyway is the
 * HB-715 failure mode.
 */
export const composeClientPayload = (
	creds: Credentials,
	options: ClientPayloadOptions = {},
	registration?: RegistrationMaterial
): ClientPayloadData => {
	// A null options object from an untyped caller counts as no options;
	// dereferencing it would leak a raw TypeError across the boundary.
	const opts = snapshotClientPayloadOptions(options)
	// The credentials claim to be normalized, but a hand-assembled
	// object from a JS host may not be: validate the shape this
	// composer actually reads — exactly like the store-load boundary
	// (normalizeLoadedCreds) — so malformed input fails with a
	// structured SessionError here instead of a raw TypeError from a
	// dereference or a silently coerced field on the wire.
	if (!creds || typeof creds !== 'object') {
		throw new SessionError('bad-credentials', 'cannot compose a client payload without credentials')
	}

	const meRaw = creds.me
	let me: { id: string; name?: string } | undefined
	if (meRaw !== undefined && meRaw !== null) {
		if (typeof meRaw !== 'object') {
			throw new SessionError('bad-credentials', 'credentials.me.id must be a string')
		}

		const meId = meRaw.id
		const meName = meRaw.name
		// HB-1018 add. 12: same identity rule as the creds boundary
		// (normalizeCredentials) — whitespace is not an identity.
		// A blank me.id used to compose a payload with the username
		// silently missing instead of failing here.
		if (typeof meId !== 'string' || meId.trim().length === 0 || /\s/.test(meId)) {
			throw new SessionError('bad-credentials', 'credentials.me.id must be a non-empty string')
		}

		if (meName !== undefined && typeof meName !== 'string') {
			throw new SessionError('bad-credentials', `credentials.me.name must be a string, got ${typeof meName}`)
		}

		// A blank stored name counts as no name (the creds boundary
		// accepts it, so refusing here would wedge every connect on
		// stored credentials); it must not become a blank pushName.
		// An explicitly supplied blank pushName option is refused
		// by requireStringField below instead.
		me = { id: meId, ...(meName !== undefined && meName.trim().length > 0 ? { name: meName } : {}) }
	}

	const passive = opts.passive
	if (passive !== undefined && typeof passive !== 'boolean') {
		throw new SessionError('bad-client-payload-options', `passive must be a boolean, got ${typeof passive}`)
	}

	const appVersion = resolveAppVersion(opts)
	const userAgent: NonNullable<ClientPayloadData['userAgent']> = {
		platform: opts.platform !== undefined ? requireNonNegativeInt(opts.platform, 'platform') : DEFAULT_PLATFORM,
		appVersion,
		mcc: opts.mcc !== undefined ? requireStringField(opts.mcc, 'mcc') : '000',
		mnc: opts.mnc !== undefined ? requireStringField(opts.mnc, 'mnc') : '000',
		osVersion: opts.osVersion !== undefined ? requireStringField(opts.osVersion, 'osVersion') : '0.1',
		device: opts.device !== undefined ? requireStringField(opts.device, 'device') : 'Desktop',
		osBuildNumber: opts.osBuildNumber !== undefined ? requireStringField(opts.osBuildNumber, 'osBuildNumber') : '0.1',
		releaseChannel:
			opts.releaseChannel !== undefined ? requireNonNegativeInt(opts.releaseChannel, 'releaseChannel') : DEFAULT_RELEASE_CHANNEL,
		localeLanguageIso6391:
			opts.localeLanguageIso6391 !== undefined ? requireStringField(opts.localeLanguageIso6391, 'localeLanguageIso6391') : 'en',
		localeCountryIso31661Alpha2: opts.countryCode !== undefined ? requireStringField(opts.countryCode, 'countryCode') : 'ID'
	}
	if (opts.manufacturer !== undefined) {
		userAgent.manufacturer = requireStringField(opts.manufacturer, 'manufacturer')
	}

	if (opts.phoneId !== undefined) {
		userAgent.phoneId = requireStringField(opts.phoneId, 'phoneId')
	}

	const payload: ClientPayloadData = {
		passive: passive ?? me !== undefined,
		userAgent,
		webInfo: {
			webSubPlatform: opts.webSubPlatform !== undefined ? requireNonNegativeInt(opts.webSubPlatform, 'webSubPlatform') : DEFAULT_WEB_SUB_PLATFORM
		},
		connectType: opts.connectType !== undefined ? requireNonNegativeInt(opts.connectType, 'connectType') : DEFAULT_CONNECT_TYPE,
		connectReason: opts.connectReason !== undefined ? requireNonNegativeInt(opts.connectReason, 'connectReason') : DEFAULT_CONNECT_REASON
	}

	if (me) {
		const username = numericUsername(me.id)
		if (username !== undefined) {
			payload.username = username
		}

		const device = numericDevice(me.id)
		if (device !== undefined) {
			payload.device = device
		}

		const pushName = opts.pushName ?? me.name
		if (pushName !== undefined) {
			payload.pushName = requireStringField(pushName, 'pushName')
		}

		payload.pull = true
		payload.lidDbMigrated = false
		return payload
	}

	// Registration mode: the pairing material is mandatory. Composing
	// without it would emit a payload the server cannot pair against —
	// the exact silent failure HB-715 documented — so fail loudly.
	const signedPreKeyRaw = registration && typeof registration === 'object' ? registration.signedPreKey : undefined
	if (!registration || typeof registration !== 'object' || !signedPreKeyRaw || typeof signedPreKeyRaw !== 'object') {
		throw new SessionError(
			'bad-credentials',
			'an unregistered payload requires the signed pre-key registration material (composeClientPayload third argument)'
		)
	}

	const signedPreKey = {
		keyId: signedPreKeyRaw.keyId,
		publicKey: signedPreKeyRaw.publicKey,
		signature: signedPreKeyRaw.signature
	}
	const registrationId = creds.registrationId
	const identityKeyRaw = creds.identityKey
	const identityPublicKey = identityKeyRaw && typeof identityKeyRaw === 'object' ? identityKeyRaw.publicKey : undefined
	const versionString = `${appVersion.primary}.${appVersion.secondary}.${appVersion.tertiary}`
	payload.pull = false
	payload.devicePairingData = {
		eRegid: encodeBigEndian(registrationId, 4, 'registrationId'),
		eKeytype: Uint8Array.of(KEY_TYPE_BYTE),
		eIdent: requireKeyBytes(identityPublicKey as Uint8Array, 'identityKey.publicKey', [32]),
		eSkeyId: encodeBigEndian(signedPreKey.keyId, 3, 'signedPreKey.keyId'),
		eSkeyVal: requireKeyBytes(signedPreKey.publicKey, 'signedPreKey.publicKey', [32, 33]),
		eSkeySig: requireKeyBytes(signedPreKey.signature, 'signedPreKey.signature', [64]),
		buildHash: createHash('md5').update(versionString).digest(),
		deviceProps: composeDeviceProps(opts)
	}
	return payload
}
