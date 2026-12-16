export {
	ACK_DECLINED,
	createClient,
	type Client,
	type ClientEventMap,
	type ClientOptions,
	type ClientReconnectOptions,
	type ConnectionState,
	type PairingChallenge,
	type ParticipatingSync,
	type PublicCredentialsView,
	type SessionPort
} from './client.js'
export { composeClientPayload, type ClientPayloadOptions, type RegistrationMaterial } from './payload.js'
export {
	BUNDLED_WA_VERSION,
	WA_VERSION_SOURCE_URL,
	WA_WEB_SW_URL,
	createConnectVersionResolver,
	fetchLatestBaileysVersion,
	fetchLatestWaVersion,
	fetchLatestWaWebVersion,
	type ConnectVersionResolver,
	type ConnectVersionResolverOptions,
	type FetchLatestWaVersionOptions,
	type LatestWaVersion,
	type WaVersionFetchImpl,
	type WaVersionFetchInit,
	type WaVersionFetchResponse
} from './wa-version.js'
