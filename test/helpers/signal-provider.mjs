// Shared stub signal provider for the client rigs.
//
// HB-789 addendum 4 (batch 3.0.26 item 142): createClient
// live-checks the host signal provider at construction — a
// kind string plus every required method as a live function.
// The partial rigs ({ ownPreKeyBundle } only) that the
// HB-895/HB-767 tests used to hand the client are now refused
// as configuration errors before the behaviour under test is
// ever reached. This stub carries the full provider surface
// with inert-but-well-formed defaults; a test overrides
// exactly the method whose behaviour it exercises (a throwing
// or malformed ownPreKeyBundle stays throwing/malformed —
// only the missing surface is filled in). Crypto operations
// refuse loudly: a rig that reaches one must override it
// explicitly instead of silently riding fabricated output.

const notImplemented = (method) => async () => {
	throw new Error(`stub signal provider: ${method} is not implemented — override it in the test rig`)
}

export const stubSignalProvider = (overrides = {}) => ({
	kind: 'stub',
	identityKeyPair: async () => ({ publicKey: new Uint8Array(32).fill(9), privateKey: new Uint8Array(32) }),
	registrationId: async () => 4242,
	generatePreKeys: async (startId, count) =>
		Array.from({ length: count }, (_, offset) => ({
			keyId: startId + offset,
			keyPair: { publicKey: new Uint8Array(32).fill(6), privateKey: new Uint8Array(32).fill(8) }
		})),
	generateSignedPreKey: async (keyId) => ({
		keyId,
		keyPair: { publicKey: new Uint8Array(32).fill(7), privateKey: new Uint8Array(32).fill(9) },
		signature: new Uint8Array(64).fill(3)
	}),
	ownPreKeyBundle: async () => ({
		signedPreKey: {
			keyId: 1,
			keyPair: { publicKey: new Uint8Array(32).fill(7), privateKey: new Uint8Array(32).fill(9) },
			signature: new Uint8Array(64).fill(3)
		},
		preKeys: [],
		signedPreKeyChanged: false
	}),
	processPeerBundle: async () => undefined,
	resetPeer: async () => undefined,
	peerSessionInfo: async () => undefined,
	encryptForPeer: notImplemented('encryptForPeer'),
	decryptFromPeer: notImplemented('decryptFromPeer'),
	createGroupSession: notImplemented('createGroupSession'),
	rotateGroupSession: notImplemented('rotateGroupSession'),
	processGroupDistribution: notImplemented('processGroupDistribution'),
	encryptForGroup: notImplemented('encryptForGroup'),
	decryptFromGroup: notImplemented('decryptFromGroup'),
	...overrides
})
