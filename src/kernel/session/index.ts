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
	MemoryCredsStore,
	normalizeCredentials,
	normalizeKeyMaterial,
	snapshotCredentials,
	type Credentials,
	type CredsStore,
	type KeyMaterialInput,
	type RawCredentials,
	type RawKeyPair
} from './creds.js'
export {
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
