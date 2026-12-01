// Public surface of the v3 kernel (codename package — local, unreleased).
//
// Layers: kernel/codec (L1 binary node codec), kernel/transport (L0),
// kernel/session (L2 Noise + credentials + pairing), signal (L3 provider
// boundary), identity (L4), bus (typed internal events), store (bounded
// collections), services (L5 host). See spec/ for the specifications each
// layer is implemented from.
export { CodecError, ConfigError, KernelError, SessionError, SignalError, TransportError } from './kernel/errors.js';
export * as codec from './kernel/codec/index.js';
export * as transport from './kernel/transport/index.js';
export * as session from './kernel/session/index.js';
export { TypedBus } from './bus/index.js';
export { EngineSignalProvider, InMemorySignalStore, parsePeerId, UnconnectedSignalProvider } from './signal/index.js';
export { classifyAddress, IdentityMap, PN_ONLY_CONTENT_KINDS, resolveOutboundAddress } from './identity/index.js';
export { BoundedMap } from './store/index.js';
export { ServiceHost } from './services/index.js';
export * as services from './services/index.js';
// Convenience flat exports for the most-used codec entry points.
export { decodeNode, encodeNode } from './kernel/codec/index.js';
// Client facade (L2/L3 composition): createClient plus its public types.
export { BUNDLED_WA_VERSION, WA_VERSION_SOURCE_URL, WA_WEB_SW_URL, composeClientPayload, createClient, createConnectVersionResolver, fetchLatestBaileysVersion, fetchLatestWaVersion, fetchLatestWaWebVersion } from './client/index.js';
// Diagnostics (flight recorder): bounded, redacted session diagnostics.
export { BLACKBOX_MAX_BYTES, BLACKBOX_MAX_ENTRIES, BLACKBOX_REDACTED, BlackBoxRecorder } from './diagnostics/index.js';
// Migration: legacy auth-state conversion into the v3 store formats.
export { applyMigration, convertLegacyAuthState } from './migration/index.js';
//# sourceMappingURL=index.js.map