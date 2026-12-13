export {
	buildStreamIntro,
	FrameReassembler,
	MAX_FRAME_SIZE,
	NoiseInitiator,
	NoiseResponder,
	PINNED_CERT_ROOT,
	STREAM_HEADER,
	TransportCipher,
	frameMessage,
	verifyCertChain,
	type InitiatorOptions,
	type ResponderOptions
} from './noise.js'
export {
	MAX_APP_STATE_COLLECTIONS,
	MAX_APP_STATE_SYNC_KEYS,
	MemoryCredsStore,
	normalizeCredentials,
	normalizeKeyMaterial,
	sameCredentialsSnapshot,
	snapshotCredentials,
	type AppStateCollectionRecord,
	type AppStateSyncKeyRecord,
	type Credentials,
	type CredsStore,
	type KeyMaterialInput,
	type RawCredentials,
	type RawKeyPair
} from './creds.js'
export {
	MAX_CODE_CHALLENGE_REISSUES,
	MAX_QR_CHALLENGE_REISSUES,
	PAIRING_EVENTS,
	PAIRING_STATES,
	PAIRING_TRANSITIONS,
	PairingMachine,
	type PairingEvent,
	type PairingMachineOptions,
	type PairingState,
	type PairingTransition
} from './pairing.js'
export {
	aesGcmDecrypt,
	aesGcmEncrypt,
	counterIv,
	ed25519Sign,
	ed25519Verify,
	generateEd25519KeyPair,
	generateX25519KeyPair,
	hkdfSha256,
	sha256,
	x25519SharedSecret,
	xeddsaSign,
	xeddsaVerify,
	type KeyPairBytes
} from './crypto.js'
export {
	decodeCertChain,
	decodeCertificateDetails,
	decodeClientPayload,
	decodeHandshakeMessage,
	encodeCertChain,
	encodeCertificateDetails,
	encodeClientFinish,
	encodeClientHello,
	encodeClientPayload,
	encodeServerHello,
	MAX_PROTO_FIELDS,
	ProtoWriter,
	readProtoFields,
	type AppVersionData,
	type CertChain,
	type CertificateDetails,
	type ClientFinish,
	type ClientPayloadData,
	type HandshakeMessage,
	type NoiseCertificate,
	type ProtoField,
	type ServerHello,
	type UserAgentData
} from './proto.js'

// Phase 2: validated pairing-code flow + node-error classifier.
export { DEFAULT_PAIRING_CODE_TIMEOUT_MS, MAX_COMPANION_FINISH_ATTEMPTS, MAX_PAIRING_CODE_TIMEOUT_MS, MIN_PAIRING_CODE_TIMEOUT_MS, PAIRING_CODE_LENGTH, PAIRING_REF_GRACE_MS, PAIRING_REF_TTL_MS, PairingCodeManager, PairingConflictError, PairingRateLimitError, buildCompanionFinishNode, buildPairingCompanionHelloNode, classifyNodeError, extractPairingReference, generatePairingCode, hasProvisionalPairingMarkers, isValidPairingRef, normalizePairingPhone, pairingRefsEqual, sanitizePairingCodeTimeoutMs, validatePairingCustomCode, type PairingCodeCredsHost, type PairingCodeManagerOptions, type PairingCodePort, type PairingRefInput } from './pairing-code.js'
