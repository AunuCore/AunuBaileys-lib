// Narrow local typings for the signal engine dependency.
//
// The installed engine package (see NOTICE) ships an incomplete
// declaration file: it omits the key-helper / curve / crypto surfaces
// this provider uses, and two of its declared shapes do not match the
// runtime (SessionCipher.encrypt returns a Buffer body, not a string;
// SessionRecord.serialize returns a JSON-shaped object, not bytes).
// Rather than widening to `any`, this module describes exactly the
// runtime surface we call — verified against the installed package —
// and every other module in this layer talks only to these types.

import * as engineModule from 'libsignal'

export interface EngineKeyPair {
	pubKey: Buffer
	privKey: Buffer
}

/** One live session entry inside a record, as the engine returns it. */
export interface EngineSessionEntry {
	indexInfo: {
		baseKey: Buffer
		remoteIdentityKey: Buffer
		used?: number
		closed?: number
	}
}

export interface EngineSessionRecord {
	serialize(): unknown
	haveOpenSession(): boolean
	getSessions(): EngineSessionEntry[]
	isClosed(session: EngineSessionEntry): boolean
}

/** Storage shape the engine classes call; every method may be async. */
export interface EngineStorage {
	loadSession(id: string): Promise<EngineSessionRecord | null | undefined>
	storeSession(id: string, session: EngineSessionRecord): Promise<void>
	// The engine calls the trust check with two arguments (no
	// direction) on both the encrypt and decrypt paths; the
	// direction is part of the shipped declaration only.
	isTrustedIdentity(identifier: string, identityKey: Uint8Array, direction?: number): Promise<boolean>
	loadPreKey(id: number | string): Promise<{ privKey: Buffer; pubKey: Buffer } | undefined>
	removePreKey(id: number): Promise<void>
	loadSignedPreKey(id?: number): Promise<{ privKey: Buffer; pubKey: Buffer }>
	getOurRegistrationId(): Promise<number>
	getOurIdentity(): Promise<{ privKey: Buffer; pubKey: Buffer }>
}

export interface EngineProtocolAddress {
	readonly id: string
	readonly deviceId: number
	toString(): string
}

export interface EnginePeerBundle {
	registrationId: number
	identityKey: Uint8Array
	signedPreKey: { keyId: number; publicKey: Uint8Array; signature: Uint8Array }
	preKey?: { keyId: number; publicKey: Uint8Array }
}

interface EngineModuleShape {
	ProtocolAddress: new (name: string, deviceId: number) => EngineProtocolAddress
	SessionBuilder: new (storage: EngineStorage, remoteAddress: EngineProtocolAddress) => {
		initOutgoing(bundle: EnginePeerBundle): Promise<void>
	}
	SessionCipher: new (storage: EngineStorage, remoteAddress: EngineProtocolAddress) => {
		encrypt(data: Buffer): Promise<{ type: number; body: Buffer }>
		decryptWhisperMessage(ciphertext: Buffer): Promise<Buffer>
		decryptPreKeyWhisperMessage(ciphertext: Buffer): Promise<Buffer>
		// Used by the provider's multi-session decrypt (HB-720):
		// decryptWithSessions returns the winning session with the
		// plaintext, so the winner is known by identity. getRecord /
		// storeRecord are the same load/store the engine's own
		// decryptWhisperMessage uses; `storage` is the view the
		// cipher was built with.
		getRecord(): Promise<EngineSessionRecord | null | undefined>
		storeRecord(record: EngineSessionRecord): Promise<void>
		decryptWithSessions(
			data: Buffer,
			sessions: EngineSessionEntry[]
		): Promise<{ session: EngineSessionEntry; plaintext: Buffer }>
		readonly storage: EngineStorage
	}
	SessionRecord: {
		deserialize(serialized: unknown): EngineSessionRecord
		createEntry(): object
		prototype: object
	}
	keyhelper: {
		generateIdentityKeyPair(): EngineKeyPair
		generateRegistrationId(): number
		generatePreKey(keyId: number): { keyId: number; keyPair: EngineKeyPair }
		generateSignedPreKey(
			identityKeyPair: EngineKeyPair,
			signedKeyId: number
		): { keyId: number; keyPair: EngineKeyPair; signature: Buffer }
	}
	curve: {
		generateKeyPair(): EngineKeyPair
		calculateAgreement(publicKey: Uint8Array, privateKey: Uint8Array): Buffer
		calculateSignature(privateKey: Uint8Array, message: Uint8Array): Buffer
		verifySignature(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean
	}
	crypto: {
		encrypt(key: Buffer, plaintext: Buffer, iv: Buffer): Buffer
		decrypt(key: Buffer, ciphertext: Buffer, iv: Buffer): Buffer
		deriveSecrets(input: Buffer, salt: Buffer, info: Buffer): [Buffer, Buffer, Buffer]
		calculateMAC(key: Buffer, data: Buffer): Buffer
	}
}

export const engine = engineModule as unknown as EngineModuleShape

// HB-338 (facet): the engine logs whole session entries with its own
// console calls when a session closes or opens ("Closing session:",
// "Opening session:", "Removing old closed session:") on ordinary
// decrypt / bundle paths. A session entry carries the root key, the
// ephemeral private key and every chain key, and Node's util.inspect
// ignores the entry's legacy inspect() method, so those log lines
// print the full key material to the host's stdout. The engine
// package must not be edited, so the least invasive fix lives here,
// at the load boundary: install a redacting custom-inspect and
// toJSON on the session entry and session record prototypes. The
// engine's behaviour and log calls are untouched — only the
// rendering of these two classes changes, to a label with no key
// material. (The alternative, muting the global console around every
// decrypt, would also swallow the host's own logging and race with
// concurrent callers, so it was rejected.)
const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom')

const installRedactedRendering = (prototype: object, label: string): void => {
	Object.defineProperty(prototype, INSPECT_CUSTOM, {
		configurable: true,
		writable: true,
		value: (): string => label
	})
	Object.defineProperty(prototype, 'toJSON', {
		configurable: true,
		writable: true,
		value: (): string => label
	})
}

installRedactedRendering(Object.getPrototypeOf(engine.SessionRecord.createEntry()), '<SessionEntry [redacted]>')
installRedactedRendering(engine.SessionRecord.prototype, '<SessionRecord [redacted]>')
