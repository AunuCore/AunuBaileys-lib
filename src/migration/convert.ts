// Legacy auth-state converter (migration phase 3 core).
//
// Reads a predecessor multi-file auth-state directory (a `creds.json`
// object plus one JSON file per key/session entity) and produces a
// structured, store-ready conversion result for the v3 stores.
//
// Design rules honoured here:
// - Pure with respect to the v3 stores: this module only reads the
//   source directory. `applyMigration` is the single place that writes
//   a conversion result into caller-supplied stores.
// - All credential key material enters v3 through the one
//   normalization boundary (`normalizeCredentials`); per-entity key
//   bytes are length-checked through the same `normalizeKeyMaterial`
//   utility. No second normalization path exists in this module.
// - Every external-file dereference is shape-guarded first. A corrupt
//   credentials file is a fatal structured `migration/*` error; a
//   corrupt per-entity file is a per-component rejection in the
//   report, never a raw TypeError and never a silent drop.
// - Components the v3 schema cannot hold are reported as
//   'lost-accepted' with a reason, following the loss matrix in
//   spec/migration-map.md Bagian 7.

import { promises as fs } from 'node:fs'
import path from 'node:path'

import { classifyAddress, type IdentityMap } from '../identity/identity.js'
import { KernelError } from '../kernel/errors.js'
import {
	normalizeCredentials,
	normalizeKeyMaterial,
	type Credentials,
	type CredsStore,
	type KeyMaterialInput,
	type RawCredentials,
	type RawKeyPair
} from '../kernel/session/creds.js'
import type { PreKeyRecord, SignedPreKeyRecord } from '../signal/provider.js'
import type { SenderKeyState, SignalStore } from '../signal/signal-store.js'

export type MigrationComponentStatus = 'moved' | 'rejected' | 'lost-accepted'

export interface MigrationComponentReport {
	component: string
	status: MigrationComponentStatus
	detail: string
	sourceFile?: string
}

export interface MigratedSession {
	/** v3 peer address form: `name.device`, the device always explicit (a missing device means device 1). */
	address: string
	serialized: string
}

export interface MigratedPeerIdentity {
	identifier: string
	identityKey: Uint8Array
}

export interface MigratedSenderKey {
	stateKey: string
	state: SenderKeyState
}

export interface MigratedAppStateSyncKey {
	/** Key id exactly as named in the source file name (base64url). */
	keyId: string
	keyIdBytes: Uint8Array
	keyData: Uint8Array
}

export interface MigratedAppStateSyncVersion {
	collection: string
	version?: number
	serialized: string
}

export interface MigratedLidMapping {
	pnJid: string
	lidJid: string
}

export interface MigrationResult {
	creds: Credentials
	preKeys: PreKeyRecord[]
	signedPreKey?: SignedPreKeyRecord
	sessions: MigratedSession[]
	peerIdentities: MigratedPeerIdentity[]
	senderKeys: MigratedSenderKey[]
	/**
	 * App-state sync keys move as conversion data: the v3 SignalStore
	 * contract has no slot for them yet, so `applyMigration` cannot
	 * persist them. They are returned here for the host to keep or to
	 * feed an app-state keys provider. See spec/panduan-migrasi.md.
	 */
	appStateSyncKeys: MigratedAppStateSyncKey[]
	appStateSyncVersions: MigratedAppStateSyncVersion[]
	/** LID<->PN pairs; applied only when the caller supplies an IdentityMap. */
	lidMappings: MigratedLidMapping[]
	report: MigrationComponentReport[]
}

export interface MigrationTargets {
	credsStore: CredsStore
	signalStore: SignalStore
	identityMap?: IdentityMap
}

export interface MigrationApplySummary {
	preKeys: number
	signedPreKey: boolean
	sessions: number
	peerIdentities: number
	senderKeys: number
	lidMappings: number
}

// Collection budgets mirror the v3 store caps (invariant A): a source
// directory larger than the target store is rejected per component
// past the cap instead of being silently truncated by eviction.
const MAX_PRE_KEY_FILES = 10_000
const MAX_SESSION_FILES = 1_000
const MAX_SENDER_KEY_FILES = 1_000
const MAX_PEER_IDENTITIES = 10_000
const MAX_APP_STATE_KEYS = 256
const MAX_APP_STATE_VERSIONS = 256
const MAX_LID_MAPPINGS = 10_000
const MAX_ENTITY_FILE_BYTES = 1024 * 1024
const MAX_APP_STATE_KEY_DATA_BYTES = 4096
const MAX_REPORT_ENTRIES = 2_000

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)

const isByteArray = (value: unknown): value is number[] =>
	Array.isArray(value) &&
	value.every((entry) => typeof entry === 'number' && Number.isInteger(entry) && entry >= 0 && entry <= 255)

const BASE64_SHAPE = /^[A-Za-z0-9+/]*={0,2}$/

/**
 * Decode one JSON-carried byte value: a base64 (or base64url) string,
 * a serialized-Buffer object (`{ type: 'Buffer', data: [...] }`), or a
 * plain byte array. Returns undefined for anything else — callers turn
 * that into a structured rejection, never a coercion.
 */
const bytesFromJsonValue = (value: unknown): Buffer | undefined => {
	if (typeof value === 'string') {
		const compact = value.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
		if (!BASE64_SHAPE.test(compact) || compact.length % 4 !== 0) {
			return undefined
		}

		return Buffer.from(compact, 'base64')
	}

	if (isByteArray(value)) {
		return Buffer.from(value)
	}

	if (isRecord(value) && isByteArray(value['data'])) {
		return Buffer.from(value['data'])
	}

	return undefined
}

/** Convert a JSON-carried key value to a normalization-boundary input, or undefined when the shape is unusable. */
const keyMaterialInput = (value: unknown): KeyMaterialInput | undefined => {
	if (typeof value === 'string') {
		return value
	}

	const bytes = bytesFromJsonValue(value)
	return bytes ? new Uint8Array(bytes) : undefined
}

const migrationError = (code: string, message: string, context?: Record<string, unknown>): KernelError =>
	new KernelError(`migration/${code}`, message, context)

/** Decode + length-check key bytes through the shared normalization utility; undefined when invalid. */
const checkedKeyBytes = (value: unknown, expectedLength: number, label: string): Buffer | undefined => {
	const bytes = bytesFromJsonValue(value)
	if (!bytes) {
		return undefined
	}

	try {
		return normalizeKeyMaterial(new Uint8Array(bytes), expectedLength, label)
	} catch {
		return undefined
	}
}

/** Find a key pair under the spellings the predecessor format uses (`public`/`private`, `pubKey`/`privKey`). */
const pairBytes = (candidate: Record<string, unknown>, label: string): { publicKey: Buffer; privateKey: Buffer } | undefined => {
	const publicBytes = checkedKeyBytes(candidate['public'] ?? candidate['pubKey'], 32, `${label}.public`)
	const privateBytes = checkedKeyBytes(candidate['private'] ?? candidate['privKey'], 32, `${label}.private`)
	if (!publicBytes || !privateBytes) {
		return undefined
	}

	return { publicKey: publicBytes, privateKey: privateBytes }
}

interface ReportSink {
	entries: MigrationComponentReport[]
	/** Entries that arrived after the report cap was reached and were not recorded individually. */
	truncatedCount: number
	add(component: string, status: MigrationComponentStatus, detail: string, sourceFile?: string): void
	/** Append the synthesized truncation marker when any entry was dropped; call once, after the last add. */
	finalize(): void
}

const createReportSink = (): ReportSink => {
	const entries: MigrationComponentReport[] = []
	const sink: ReportSink = {
		entries,
		truncatedCount: 0,
		add(component, status, detail, sourceFile) {
			if (entries.length >= MAX_REPORT_ENTRIES) {
				sink.truncatedCount += 1
				return
			}

			entries.push({ component, status, detail, ...(sourceFile !== undefined ? { sourceFile } : {}) })
		},
		finalize() {
			if (sink.truncatedCount === 0) {
				return
			}

			entries.push({
				component: 'report/truncated',
				status: 'lost-accepted',
				detail:
					`${sink.truncatedCount} report entries were not recorded individually because the report reached its ` +
					`${MAX_REPORT_ENTRIES}-entry cap; the conversion itself is complete — only this audit trail is truncated`
			})
		}
	}
	return sink
}

const readJsonFile = async (dir: string, name: string): Promise<{ ok: true; value: unknown } | { ok: false; reason: string }> => {
	let text: string
	try {
		const stat = await fs.stat(path.join(dir, name))
		if (stat.size > MAX_ENTITY_FILE_BYTES) {
			return { ok: false, reason: `file is ${stat.size} bytes, above the ${MAX_ENTITY_FILE_BYTES}-byte conversion cap` }
		}

		text = await fs.readFile(path.join(dir, name), 'utf8')
	} catch (err) {
		return { ok: false, reason: `file could not be read: ${err instanceof Error ? err.message : String(err)}` }
	}

	try {
		return { ok: true, value: JSON.parse(text) as unknown }
	} catch {
		return { ok: false, reason: 'file is not valid JSON' }
	}
}

/** Build a RawKeyPair for the normalization boundary, or fail the whole conversion naming the field. */
const requireRawPair = (value: unknown, field: string): RawKeyPair => {
	if (!isRecord(value)) {
		throw migrationError('bad-creds', `legacy creds field "${field}" is missing or not an object`, { field })
	}

	const publicInput = keyMaterialInput(value['public'])
	const privateInput = keyMaterialInput(value['private'])
	if (publicInput === undefined || privateInput === undefined) {
		throw migrationError('bad-creds', `legacy creds field "${field}" does not carry usable public/private key material`, { field })
	}

	return { public: publicInput, private: privateInput }
}

interface CredsOutcome {
	creds: Credentials
	signedPreKey?: SignedPreKeyRecord
	peerIdentities: MigratedPeerIdentity[]
	meUser: string | undefined
}

const convertCreds = async (dir: string, report: ReportSink): Promise<CredsOutcome> => {
	const read = await readJsonFile(dir, 'creds.json')
	if (!read.ok) {
		throw migrationError('corrupt-creds', `legacy creds.json cannot be converted: ${read.reason}`)
	}

	const raw = read.value
	if (!isRecord(raw)) {
		throw migrationError('bad-creds', 'legacy creds.json is not a JSON object')
	}

	if (raw['registered'] === false) {
		throw migrationError(
			'not-registered',
			'legacy creds are marked unregistered: there is no completed session to migrate; pair again on v3 instead'
		)
	}

	const identityPair = requireRawPair(raw['signedIdentityKey'], 'signedIdentityKey')
	const noisePair = requireRawPair(raw['noiseKey'], 'noiseKey')
	const registrationId = raw['registrationId']
	if (typeof registrationId !== 'number') {
		throw migrationError('bad-creds', `legacy creds field "registrationId" must be a number, got ${typeof registrationId}`, {
			field: 'registrationId'
		})
	}

	const rawCreds: RawCredentials = { identityKey: identityPair, noiseKey: noisePair, registrationId }

	let meUser: string | undefined
	const meRaw = raw['me']
	if (meRaw !== undefined) {
		if (!isRecord(meRaw) || typeof meRaw['id'] !== 'string' || meRaw['id'].length === 0) {
			throw migrationError('bad-creds', 'legacy creds field "me" must be an object with a non-empty string id', { field: 'me' })
		}

		rawCreds.me = { id: meRaw['id'], ...(typeof meRaw['name'] === 'string' ? { name: meRaw['name'] } : {}) }
		meUser = meRaw['id'].split('@')[0]?.split(':')[0]
	}

	const advRaw = raw['advSecretKey']
	if (advRaw !== undefined) {
		const advInput = keyMaterialInput(advRaw)
		if (advInput === undefined) {
			throw migrationError('bad-creds', 'legacy creds field "advSecretKey" does not carry usable key material', {
				field: 'advSecretKey'
			})
		}

		rawCreds.advSecretKey = advInput
	}

	// The predecessor `account` object is opaque server-issued account
	// detail: it crosses as the exact JSON bytes, which is the form the
	// v3 opaque account-details field preserves byte-for-byte.
	let accountMoved = false
	const accountRaw = raw['account']
	if (isRecord(accountRaw)) {
		rawCreds.accountDetails = Buffer.from(JSON.stringify(accountRaw), 'utf8')
		accountMoved = true
	} else if (accountRaw !== undefined) {
		report.add('creds/account-details', 'rejected', 'legacy "account" field is not an object; its bytes cannot be preserved exactly')
	}

	let creds: Credentials
	try {
		creds = normalizeCredentials(rawCreds)
	} catch (err) {
		throw migrationError('bad-creds', `legacy credentials failed v3 normalization: ${err instanceof Error ? err.message : String(err)}`)
	}

	report.add('creds/identity-key', 'moved', 'signing identity key pair crossed through the v3 normalization boundary')
	report.add('creds/noise-key', 'moved', 'static noise key pair crossed through the v3 normalization boundary')
	report.add('creds/registration-id', 'moved', 'registration id carried over')
	if (rawCreds.me) {
		report.add('creds/me', 'moved', 'own identity info carried over; the migrated session resumes as registered without pairing again')
	} else {
		report.add('creds/me', 'lost-accepted', 'no "me" info in legacy creds: the session will need pairing on v3 before it can register')
	}

	if (advRaw !== undefined) {
		report.add('creds/adv-secret-key', 'moved', 'ADV secret crossed through the v3 normalization boundary')
	}

	if (accountMoved) {
		report.add('creds/account-details', 'moved', 'account detail object preserved byte-exact as the opaque v3 account-details blob')
	}

	// Signed pre-key lives inside creds.json in the predecessor format.
	let signedPreKey: SignedPreKeyRecord | undefined
	const signedRaw = raw['signedPreKey']
	if (signedRaw === undefined) {
		report.add('creds/signed-pre-key', 'rejected', 'no signed pre-key in legacy creds; the v3 provider will generate a fresh one')
	} else if (!isRecord(signedRaw)) {
		report.add('creds/signed-pre-key', 'rejected', 'legacy signedPreKey is not an object')
	} else {
		const pairCandidate = isRecord(signedRaw['keyPair']) ? signedRaw['keyPair'] : signedRaw
		const pair = pairBytes(pairCandidate, 'signedPreKey')
		const signature = checkedKeyBytes(signedRaw['signature'], 64, 'signedPreKey.signature')
		const keyIdRaw = signedRaw['keyId']
		const keyId = typeof keyIdRaw === 'number' && Number.isInteger(keyIdRaw) && keyIdRaw >= 0 ? keyIdRaw : 1
		if (!pair || !signature) {
			report.add('creds/signed-pre-key', 'rejected', 'legacy signedPreKey does not carry a usable key pair and 64-byte signature')
		} else {
			signedPreKey = { keyId, keyPair: { publicKey: pair.publicKey, privateKey: pair.privateKey }, signature }
			report.add('creds/signed-pre-key', 'moved', `signed pre-key ${keyId} carried over`)
		}
	}

	// Peer identities pinned in creds (trust-on-first-use records).
	const peerIdentities: MigratedPeerIdentity[] = []
	const identitiesRaw = raw['signalIdentities']
	if (identitiesRaw !== undefined) {
		if (!Array.isArray(identitiesRaw)) {
			report.add('creds/signal-identities', 'rejected', 'legacy signalIdentities is not an array')
		} else {
			let moved = 0
			let rejected = 0
			for (const entry of identitiesRaw) {
				if (peerIdentities.length >= MAX_PEER_IDENTITIES) {
					rejected += 1
					continue
				}

				if (!isRecord(entry)) {
					rejected += 1
					continue
				}

				const identifierRaw = entry['identifier']
				let identifier: string | undefined
				if (typeof identifierRaw === 'string' && identifierRaw.length > 0) {
					identifier = identifierRaw
				} else if (isRecord(identifierRaw) && typeof identifierRaw['name'] === 'string' && identifierRaw['name'].length > 0) {
					const device = identifierRaw['deviceId']
					identifier =
						typeof device === 'number' && Number.isInteger(device) && device > 0
							? `${identifierRaw['name']}.${device}`
							: identifierRaw['name']
				}

				const keyBytes = checkedKeyBytes(entry['identityKey'] ?? entry['identifierKey'], 33, 'signalIdentity')
				if (identifier === undefined || !keyBytes) {
					rejected += 1
					continue
				}

				peerIdentities.push({ identifier, identityKey: keyBytes })
				moved += 1
			}

			if (moved > 0) {
				report.add('creds/signal-identities', 'moved', `${moved} pinned peer identit${moved === 1 ? 'y' : 'ies'} carried over`)
			}

			if (rejected > 0) {
				report.add('creds/signal-identities', 'rejected', `${rejected} pinned peer identit${rejected === 1 ? 'y' : 'ies'} had an unusable shape or key`)
			}
		}
	}

	// Components with no v3 counterpart: reported, never silently dropped.
	if (raw['pairingEphemeralKeyPair'] !== undefined) {
		report.add(
			'creds/pairing-ephemeral-key-pair',
			'lost-accepted',
			'an in-flight pairing challenge cannot migrate mid-state-machine; finish pairing on the old line or pair again on v3'
		)
	}

	if (raw['processedHistoryMessages'] !== undefined || raw['accountSyncCounter'] !== undefined) {
		report.add(
			'creds/history-progress',
			'lost-accepted',
			'history sync progress markers reset on migration; history sync may trigger once more, no account data is lost'
		)
	}

	if (raw['myAppStateKeyId'] !== undefined) {
		report.add(
			'creds/app-state-key-pointer',
			'lost-accepted',
			'the current-key pointer has no v3 field; the app-state sync keys themselves move as conversion data'
		)
	}

	if (raw['firstUnuploadedPreKeyId'] !== undefined || raw['nextPreKeyId'] !== undefined) {
		report.add(
			'creds/pre-key-counters',
			'lost-accepted',
			'pre-key id counters are not stored by v3; the pre-keys themselves move and the provider continues after the highest stored id'
		)
	}

	const metadataFields = ['platform', 'deviceId', 'phoneId', 'identityId', 'accountSettings', 'backupToken', 'registration']
	if (metadataFields.some((field) => raw[field] !== undefined)) {
		report.add(
			'creds/device-metadata',
			'lost-accepted',
			'device/platform metadata fields have no counterpart in the v3 credentials schema and are not needed to resume the session'
		)
	}

	return { creds, ...(signedPreKey ? { signedPreKey } : {}), peerIdentities, meUser }
}

/**
 * Reverse the predecessor session-file identifier encoding, then render
 * the v3 peer address. The device is always explicit (`name.device`,
 * defaulting to device 1): the signal provider normalizes every peer
 * id to that form before querying the store, so a bare `name` key
 * would never be found.
 */
const sessionAddressFromIdentifier = (identifier: string): string | undefined => {
	const decoded = identifier.replace(/_/g, '.')
	const atIndex = decoded.indexOf('@')
	const userPart = atIndex >= 0 ? decoded.slice(0, atIndex) : decoded
	const name = userPart.split(/[:.-]/)[0]
	if (!name || name.length === 0) {
		return undefined
	}

	const deviceMatch = /[:.-](\d+)$/.exec(userPart)
	const device = deviceMatch ? Number.parseInt(deviceMatch[1] as string, 10) : 1
	return `${name}.${device}`
}

const convertPreKeyFile = async (
	dir: string,
	name: string,
	idText: string,
	result: MigrationResult,
	report: ReportSink
): Promise<void> => {
	const keyId = Number.parseInt(idText, 10)
	if (!Number.isInteger(keyId) || keyId < 0) {
		report.add(`pre-key/${idText}`, 'rejected', 'pre-key file name does not carry a valid numeric id', name)
		return
	}

	if (result.preKeys.length >= MAX_PRE_KEY_FILES) {
		report.add(`pre-key/${keyId}`, 'rejected', 'pre-key budget of the v3 store is exhausted', name)
		return
	}

	const read = await readJsonFile(dir, name)
	if (!read.ok || !isRecord(read.value)) {
		report.add(`pre-key/${keyId}`, 'rejected', read.ok ? 'pre-key file is not a JSON object' : read.reason, name)
		return
	}

	const candidate = isRecord(read.value['keyPair']) ? read.value['keyPair'] : read.value
	const pair = pairBytes(candidate, `preKey${keyId}`)
	if (!pair) {
		report.add(`pre-key/${keyId}`, 'rejected', 'pre-key file does not carry a usable 32-byte key pair', name)
		return
	}

	result.preKeys.push({ keyId, keyPair: { publicKey: pair.publicKey, privateKey: pair.privateKey } })
	report.add(`pre-key/${keyId}`, 'moved', 'one-time pre-key carried over', name)
}

const convertSessionFile = async (
	dir: string,
	name: string,
	identifier: string,
	result: MigrationResult,
	report: ReportSink
): Promise<void> => {
	const address = sessionAddressFromIdentifier(identifier)
	if (address === undefined) {
		report.add(`session/${identifier}`, 'rejected', 'session file identifier does not decode to a peer address', name)
		return
	}

	if (result.sessions.length >= MAX_SESSION_FILES) {
		report.add(`session/${address}`, 'rejected', 'session budget of the v3 store is exhausted', name)
		return
	}

	const read = await readJsonFile(dir, name)
	if (!read.ok) {
		report.add(`session/${address}`, 'rejected', read.reason, name)
		return
	}

	if (!isRecord(read.value) && !Array.isArray(read.value)) {
		report.add(`session/${address}`, 'rejected', 'session record is not a JSON object', name)
		return
	}

	// Session records are opaque serialized data to the v3 store: the
	// parsed record is re-serialized verbatim as the stored string.
	result.sessions.push({ address, serialized: JSON.stringify(read.value) })
	report.add(`session/${address}`, 'moved', 'peer session record carried over verbatim as serialized store data', name)
}

/** Extract a v3 SenderKeyState from the predecessor serialized sender-key record shape; undefined when the shape does not map. */
const senderKeyStateFromRecord = (value: unknown): SenderKeyState | undefined => {
	if (!isRecord(value)) {
		return undefined
	}

	const statesRaw = value['_senderKeyStates']
	const firstState = Array.isArray(statesRaw) ? statesRaw[0] : value
	if (!isRecord(firstState)) {
		return undefined
	}

	const keyIdRaw = firstState['senderKeyId'] ?? firstState['keyId']
	if (typeof keyIdRaw !== 'number' || !Number.isInteger(keyIdRaw) || keyIdRaw < 0) {
		return undefined
	}

	const chainRaw = firstState['senderChainKey']
	if (!isRecord(chainRaw)) {
		return undefined
	}

	const iterationRaw = chainRaw['iteration']
	const chainKey = checkedKeyBytes(chainRaw['seed'], 32, 'senderChainKey.seed')
	if (typeof iterationRaw !== 'number' || !Number.isInteger(iterationRaw) || iterationRaw < 0 || !chainKey) {
		return undefined
	}

	const signingRaw = firstState['senderSigningKey']
	if (!isRecord(signingRaw)) {
		return undefined
	}

	const signingPairCandidate = isRecord(signingRaw['keyPair']) ? signingRaw['keyPair'] : signingRaw
	const signingPublicKey = checkedKeyBytes(signingPairCandidate['public'] ?? signingPairCandidate['pubKey'], 33, 'senderSigningKey.public')
	if (!signingPublicKey) {
		return undefined
	}

	const state: SenderKeyState = {
		keyId: keyIdRaw,
		iteration: iterationRaw,
		chainKey,
		signingPublicKey,
		skippedMessageKeys: []
	}
	const signingPrivate = checkedKeyBytes(signingPairCandidate['private'] ?? signingPairCandidate['privKey'], 32, 'senderSigningKey.private')
	if (signingPrivate) {
		state.signingPrivateKey = signingPrivate
	}

	const messageKeysRaw = firstState['senderMessageKeys']
	if (Array.isArray(messageKeysRaw)) {
		for (const entry of messageKeysRaw) {
			if (!isRecord(entry)) {
				continue
			}

			const entryIteration = entry['iteration']
			const messageKey = checkedKeyBytes(entry['seed'], 32, 'senderMessageKey.seed')
			if (typeof entryIteration === 'number' && Number.isInteger(entryIteration) && entryIteration >= 0 && messageKey) {
				state.skippedMessageKeys.push({ iteration: entryIteration, messageKey })
			}
		}
	}

	return state
}

const convertSenderKeyFile = async (
	dir: string,
	name: string,
	rest: string,
	meUser: string | undefined,
	result: MigrationResult,
	report: ReportSink
): Promise<void> => {
	const separator = rest.indexOf('__')
	if (separator <= 0) {
		report.add(`sender-key/${rest}`, 'rejected', 'sender-key file name does not carry a group and sender', name)
		return
	}

	if (result.senderKeys.length >= MAX_SENDER_KEY_FILES) {
		report.add(`sender-key/${rest}`, 'rejected', 'sender-key budget of the v3 store is exhausted', name)
		return
	}

	const groupId = rest.slice(0, separator)
	const sender = rest.slice(separator + 2)
	const read = await readJsonFile(dir, name)
	if (!read.ok) {
		report.add(`sender-key/${groupId}`, 'rejected', read.reason, name)
		return
	}

	const state = senderKeyStateFromRecord(read.value)
	if (!state) {
		report.add(
			`sender-key/${groupId}`,
			'rejected',
			'sender-key record shape does not map onto the v3 sender-key state; the group key will be redistributed naturally on the next group message',
			name
		)
		return
	}

	const senderUser = sender.split('@')[0] ?? sender
	const senderName = senderUser.split(':')[0]?.split('.')[0] ?? senderUser
	const deviceMatch = /[:.](\d+)$/.exec(senderUser)
	const device = deviceMatch ? Number.parseInt(deviceMatch[1] as string, 10) : 1
	// The peer form always carries the device explicitly (`name.device`,
	// defaulting to device 1), matching the key the provider queries.
	const stateKey = meUser !== undefined && senderName === meUser ? `own:${groupId}` : `peer:${groupId}:${senderName}.${device}`
	result.senderKeys.push({ stateKey, state })
	report.add(`sender-key/${groupId}`, 'moved', `group sender-key state carried over under store key "${stateKey}"`, name)
}

const convertAppStateKeyFile = async (
	dir: string,
	name: string,
	keyId: string,
	result: MigrationResult,
	report: ReportSink
): Promise<void> => {
	if (result.appStateSyncKeys.length >= MAX_APP_STATE_KEYS) {
		report.add(`app-state-sync-key/${keyId}`, 'rejected', 'app-state sync key budget is exhausted', name)
		return
	}

	const read = await readJsonFile(dir, name)
	if (!read.ok) {
		report.add(`app-state-sync-key/${keyId}`, 'rejected', read.reason, name)
		return
	}

	const keyData = isRecord(read.value) ? bytesFromJsonValue(read.value['keyData']) : bytesFromJsonValue(read.value)
	const keyIdBytes = bytesFromJsonValue(keyId)
	if (!keyData || keyData.length === 0 || keyData.length > MAX_APP_STATE_KEY_DATA_BYTES || !keyIdBytes) {
		report.add(`app-state-sync-key/${keyId}`, 'rejected', 'app-state sync key file does not carry usable key data', name)
		return
	}

	result.appStateSyncKeys.push({ keyId, keyIdBytes, keyData })
	report.add(
		`app-state-sync-key/${keyId}`,
		'moved',
		'app-state sync key carried over as conversion data (the v3 store contract has no slot for it yet; the host keeps it or feeds an app-state keys provider)',
		name
	)
}

const convertAppStateVersionFile = async (
	dir: string,
	name: string,
	collection: string,
	result: MigrationResult,
	report: ReportSink
): Promise<void> => {
	if (result.appStateSyncVersions.length >= MAX_APP_STATE_VERSIONS) {
		report.add(`app-state-sync-version/${collection}`, 'rejected', 'app-state version budget is exhausted', name)
		return
	}

	const read = await readJsonFile(dir, name)
	if (!read.ok || !isRecord(read.value)) {
		report.add(
			`app-state-sync-version/${collection}`,
			'rejected',
			read.ok ? 'app-state version file is not a JSON object' : read.reason,
			name
		)
		return
	}

	const versionRaw = read.value['version']
	const version = typeof versionRaw === 'number' && Number.isInteger(versionRaw) && versionRaw >= 0 ? versionRaw : undefined
	result.appStateSyncVersions.push({ collection, ...(version !== undefined ? { version } : {}), serialized: JSON.stringify(read.value) })
	report.add(
		`app-state-sync-version/${collection}`,
		'moved',
		'app-state collection version carried over as conversion data (the v3 store contract has no slot for it yet)',
		name
	)
}

/** True when a rendered PN/LID pair has the address shapes the identity map requires (numeric users, PN server first, LID server second). */
const isValidLidMappingPair = (pnJid: string, lidJid: string): boolean => {
	const numericUser = (jid: string): boolean => /^[0-9]+$/.test(jid.split('@')[0]?.split(':')[0] ?? '')
	return classifyAddress(pnJid) === 'user-pn' && classifyAddress(lidJid) === 'user-lid' && numericUser(pnJid) && numericUser(lidJid)
}

const convertLidMappingFile = async (
	dir: string,
	name: string,
	pn: string,
	result: MigrationResult,
	report: ReportSink
): Promise<void> => {
	// The predecessor writes a `<lid>_reverse` bookkeeping file beside
	// every forward mapping (its content is the forward pair read
	// backwards). It is not a mapping of its own: skip it explicitly in
	// the report instead of linking a ghost pair.
	if (pn.endsWith('_reverse')) {
		report.add(
			`lid-mapping/${pn}`,
			'lost-accepted',
			'reverse bookkeeping file for a forward LID mapping; it carries no mapping of its own and is skipped',
			name
		)
		return
	}

	if (result.lidMappings.length >= MAX_LID_MAPPINGS) {
		report.add(`lid-mapping/${pn}`, 'rejected', 'LID mapping budget is exhausted', name)
		return
	}

	const read = await readJsonFile(dir, name)
	if (!read.ok) {
		report.add(`lid-mapping/${pn}`, 'rejected', read.reason, name)
		return
	}

	let lid: string | undefined
	if (typeof read.value === 'string' && read.value.length > 0) {
		lid = read.value
	} else if (isRecord(read.value) && typeof read.value['lid'] === 'string' && read.value['lid'].length > 0) {
		lid = read.value['lid']
	}

	if (lid === undefined) {
		report.add(`lid-mapping/${pn}`, 'rejected', 'LID mapping file does not carry a LID value', name)
		return
	}

	const pnJid = pn.includes('@') ? pn : `${pn}@s.whatsapp.net`
	const lidJid = lid.includes('@') ? lid : `${lid}@lid`
	if (!isValidLidMappingPair(pnJid, lidJid)) {
		report.add(
			`lid-mapping/${pn}`,
			'rejected',
			'LID mapping does not carry a valid phone-number/LID address pair; it is rejected here instead of failing the whole migration when applied',
			name
		)
		return
	}

	result.lidMappings.push({ pnJid, lidJid })
	report.add(
		`lid-mapping/${pn}`,
		'moved',
		'LID<->PN mapping carried over as conversion data; applied when the caller supplies an identity map',
		name
	)
}

/**
 * Convert a predecessor multi-file auth-state directory into a
 * store-ready v3 migration result. Pure with respect to the v3
 * stores: nothing is written anywhere; use `applyMigration` to apply
 * the result. Fatal credential problems throw a KernelError with a
 * stable `migration/*` code; per-entity problems land in the report.
 */
export const convertLegacyAuthState = async (sourceDir: string): Promise<MigrationResult> => {
	if (typeof sourceDir !== 'string' || sourceDir.length === 0) {
		throw migrationError('bad-source', 'a source directory path is required')
	}

	let dirStat
	try {
		dirStat = await fs.stat(sourceDir)
	} catch {
		throw migrationError('source-not-found', `legacy auth-state source directory does not exist: ${sourceDir}`, { sourceDir })
	}

	if (!dirStat.isDirectory()) {
		throw migrationError('source-not-found', `legacy auth-state source is not a directory: ${sourceDir}`, { sourceDir })
	}

	const report = createReportSink()
	const credsOutcome = await convertCreds(sourceDir, report)

	const result: MigrationResult = {
		creds: credsOutcome.creds,
		preKeys: [],
		...(credsOutcome.signedPreKey ? { signedPreKey: credsOutcome.signedPreKey } : {}),
		sessions: [],
		peerIdentities: credsOutcome.peerIdentities,
		senderKeys: [],
		appStateSyncKeys: [],
		appStateSyncVersions: [],
		lidMappings: [],
		report: report.entries
	}

	let names: string[]
	try {
		names = (await fs.readdir(sourceDir)).sort()
	} catch (err) {
		throw migrationError('source-not-found', `legacy auth-state source directory cannot be listed: ${err instanceof Error ? err.message : String(err)}`)
	}

	for (const name of names) {
		if (name === 'creds.json' || !name.endsWith('.json')) {
			if (name !== 'creds.json') {
				report.add(`file/${name}`, 'lost-accepted', 'not part of the predecessor auth-state format; process caches are rebuilt at runtime')
			}

			continue
		}

		const stem = name.slice(0, -'.json'.length)
		if (stem.startsWith('pre-key-')) {
			await convertPreKeyFile(sourceDir, name, stem.slice('pre-key-'.length), result, report)
		} else if (stem.startsWith('session-')) {
			await convertSessionFile(sourceDir, name, stem.slice('session-'.length), result, report)
		} else if (stem.startsWith('sender-key-')) {
			await convertSenderKeyFile(sourceDir, name, stem.slice('sender-key-'.length), credsOutcome.meUser, result, report)
		} else if (stem.startsWith('app-state-sync-key-')) {
			await convertAppStateKeyFile(sourceDir, name, stem.slice('app-state-sync-key-'.length), result, report)
		} else if (stem.startsWith('app-state-sync-version-')) {
			await convertAppStateVersionFile(sourceDir, name, stem.slice('app-state-sync-version-'.length), result, report)
		} else if (stem.startsWith('lid-mapping-')) {
			await convertLidMappingFile(sourceDir, name, stem.slice('lid-mapping-'.length), result, report)
		} else {
			report.add(`file/${name}`, 'lost-accepted', 'unrecognized auth-state file; process caches are rebuilt at runtime and nothing account-bearing is lost')
		}
	}

	result.preKeys.sort((a, b) => a.keyId - b.keyId)
	report.finalize()
	return result
}

/**
 * Apply a conversion result to caller-supplied v3 stores: credentials
 * to the CredsStore, identity/registration/pre-keys/signed pre-key/
 * sessions/peer identities/sender keys to the SignalStore, and LID
 * mappings to the IdentityMap when one is supplied. App-state sync
 * keys and versions have no v3 store slot yet and stay in the result
 * for the host (see the note on MigrationResult).
 */
export const applyMigration = async (result: MigrationResult, targets: MigrationTargets): Promise<MigrationApplySummary> => {
	if (!result || typeof result !== 'object' || !targets || typeof targets !== 'object' || !targets.credsStore || !targets.signalStore) {
		throw migrationError('bad-targets', 'applyMigration needs a conversion result plus credsStore and signalStore targets')
	}

	await targets.credsStore.save(result.creds)
	const store = targets.signalStore
	// Representation translation at this boundary: credentials hold the
	// identity public key as 32 raw bytes (the creds normalization
	// contract), while the signal store holds the 33-byte prefixed form
	// (0x05 type prefix plus the 32 key bytes) that the provider itself
	// generates and validates on load. Prefix it here so a migrated
	// identity is indistinguishable from a native one.
	const identityPublicKey = new Uint8Array(33)
	identityPublicKey[0] = 0x05
	identityPublicKey.set(result.creds.identityKey.publicKey, 1)
	await store.saveIdentity({
		publicKey: identityPublicKey,
		privateKey: new Uint8Array(result.creds.identityKey.privateKey)
	})
	await store.saveRegistrationId(result.creds.registrationId)
	for (const record of result.preKeys) {
		await store.savePreKey(record)
	}

	if (result.signedPreKey) {
		await store.saveSignedPreKey(result.signedPreKey)
	}

	for (const session of result.sessions) {
		await store.saveSession(session.address, session.serialized)
	}

	for (const identity of result.peerIdentities) {
		await store.savePeerIdentity(identity.identifier, identity.identityKey)
	}

	for (const senderKey of result.senderKeys) {
		await store.saveSenderKeyState(senderKey.stateKey, senderKey.state)
	}

	let lidMappings = 0
	if (targets.identityMap) {
		for (const mapping of result.lidMappings) {
			targets.identityMap.link(mapping.pnJid, mapping.lidJid)
			lidMappings += 1
		}
	}

	return {
		preKeys: result.preKeys.length,
		signedPreKey: result.signedPreKey !== undefined,
		sessions: result.sessions.length,
		peerIdentities: result.peerIdentities.length,
		senderKeys: result.senderKeys.length,
		lidMappings
	}
}
