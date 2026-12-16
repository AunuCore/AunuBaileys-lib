export { CodecError, ConfigError, KernelError, SessionError, SignalError, TransportError } from './kernel/errors.js';
export * as codec from './kernel/codec/index.js';
export * as transport from './kernel/transport/index.js';
export * as session from './kernel/session/index.js';
export { TypedBus, type BusErrorHook, type BusHandler } from './bus/index.js';
export { EngineSignalProvider, InMemorySignalStore, parsePeerId, UnconnectedSignalProvider, type CiphertextKind, type InMemorySignalStoreOptions, type PeerPreKeyBundle, type PreKeyRecord, type SenderKeyState, type SignalProvider, type SignalStore, type SignalStoreEviction, type SignalStoreEvictionKind, type SignedPreKeyRecord, type StoredIdentityKeyPair } from './signal/index.js';
export { classifyAddress, IdentityMap, PN_ONLY_CONTENT_KINDS, resolveOutboundAddress, type AddressKind, type OutboundAddressDecision, type OutboundAddressInput } from './identity/index.js';
export { BoundedMap, type BoundedMapOptions } from './store/index.js';
export { ServiceHost, type DomainService, type ServiceFault } from './services/index.js';
export * as services from './services/index.js';
export { decodeNode, encodeNode, type BinaryNode } from './kernel/codec/index.js';
export { BUNDLED_WA_VERSION, WA_VERSION_SOURCE_URL, WA_WEB_SW_URL, composeClientPayload, createClient, createConnectVersionResolver, fetchLatestBaileysVersion, fetchLatestWaVersion, fetchLatestWaWebVersion, type Client, type ClientEventMap, type ClientOptions, type ClientPayloadOptions, type ClientReconnectOptions, type ConnectVersionResolver, type ConnectVersionResolverOptions, type ConnectionState, type FetchLatestWaVersionOptions, type LatestWaVersion, type PairingChallenge, type ParticipatingSync, type PublicCredentialsView, type RegistrationMaterial, type SessionPort, type WaVersionFetchImpl, type WaVersionFetchInit, type WaVersionFetchResponse } from './client/index.js';
export { BLACKBOX_MAX_BYTES, BLACKBOX_MAX_ENTRIES, BLACKBOX_REDACTED, BlackBoxRecorder, type BlackBoxAttachOptions, type BlackBoxCategory, type BlackBoxEntry, type BlackBoxOptions, type BlackBoxSnapshot, type BlackBoxStats } from './diagnostics/index.js';
export { applyMigration, convertLegacyAuthState, type MigratedAppStateSyncKey, type MigratedAppStateSyncVersion, type MigratedLidMapping, type MigratedPeerIdentity, type MigratedSenderKey, type MigratedSession, type MigrationApplySummary, type MigrationComponentReport, type MigrationComponentStatus, type MigrationResult, type MigrationTargets } from './migration/index.js';
//# sourceMappingURL=index.d.ts.map