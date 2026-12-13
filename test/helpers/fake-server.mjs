// Offline fake server rig for kernel tests.
//
// A local WebSocket server that speaks just enough of the wire protocol
// to exercise the kernel end to end: it accepts a connection, runs the
// responder side of the Noise XX handshake with a self-issued
// certificate chain (root -> intermediate -> leaf certifying the server
// identity key), then echoes encrypted binary nodes back to the client.
// No external network, no real service — everything is generated here.
//
// Scripted mode (for E2E tests): pass options to observe and drive the
// wire instead of echoing:
//
//   startFakeServer({
//     onStanza: (node, connection) => { ... }, // every decrypted inbound node
//     script: (node, connection) => node | undefined // reply per node; undefined = silence
//   })
//
// Without options the rig behaves exactly as before (echo). Either way
// the rig records every decrypted inbound node in `receivedNodes` (and
// per connection), and exposes `sendNode(node)` — rig-wide (all open
// connections) and per connection — so a test can push stanzas to the
// client through the same encrypted channel.
//
// HB-1035 addendum 14 rig extensions: the rig also records the raw
// decrypted frame bytes aligned with `receivedNodes`
// (`receivedFrames`, so a test can byte-compare a stanza the real
// client emitted), the decoded-handshake ClientPayload bytes per
// connection (`clientPayloads`, so payload assertions run on the
// bytes the client actually sent), and accepts an `onHandshake`
// hook fired the moment a connection's transport cipher exists.

import { WebSocketServer } from 'ws'

import {
	decodeNode,
	encodeNode
} from '../../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	NoiseResponder,
	STREAM_HEADER,
	xeddsaSign,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
} from '../../dist/esm/kernel/session/index.js'

const FAR_FUTURE = 4_102_444_800 // 2100-01-01, test certificates do not expire mid-test

const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({
		serial: 1,
		notAfter: FAR_FUTURE,
		key: intermediatePair.publicKey,
		issuerSerial: 0
	})
	const intermediate = {
		details: intermediateDetails,
		signature: xeddsaSign(rootPair, intermediateDetails)
	}
	const leafDetails = encodeCertificateDetails({
		serial: 2,
		notAfter: FAR_FUTURE,
		key: serverIdentity.publicKey
	})
	const leaf = {
		details: leafDetails,
		signature: xeddsaSign(intermediatePair, leafDetails)
	}
	return { leaf, intermediate }
}

/**
 * Start the rig. Returns { url, rootPublicKey, serverIdentity,
 * receivedNodes, connections, sendNode, close }.
 * The client under test must be configured with `rootPublicKey` as its
 * certificate root (serial 0) to accept the rig's chain.
 *
 * Options (all optional; omitting them keeps the original echo rig):
 * - onStanza(node, connection): observation hook for every decrypted
 *   inbound node. A throwing hook is swallowed so observation can never
 *   break the rig; it never affects the reply.
 * - script(node, connection): replaces the default echo. Return a node
 *   to send back, or undefined for silence.
 */
export const startFakeServer = async (options = {}) => {
	const { onStanza, script, onHandshake } = options
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const certChain = buildChain(rootPair, serverIdentity)

	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	const { port } = wss.address()

	const receivedNodes = []
	const receivedFrames = []
	const clientPayloads = []
	const connections = []

	wss.on('connection', (socket) => {
		const responder = new NoiseResponder({
			identity: serverIdentity,
			prologue: STREAM_HEADER,
			certChain
		})
		const reassembler = new FrameReassembler()
		let cipher
		let introChecked = false

		const connection = {
			receivedNodes: [],
			receivedFrames: [],
			clientPayload: undefined,
			closed: false,
			sendNode(node) {
				if (!cipher) {
					throw new Error('rig connection has not finished the handshake yet')
				}

				if (socket.readyState !== 1) {
					throw new Error('rig connection is not open')
				}

				socket.send(frameMessage(cipher.encrypt(encodeNode(node))))
			},
			close() {
				socket.close()
			}
		}
		connections.push(connection)
		socket.on('close', () => {
			connection.closed = true
		})

		socket.on('message', (data) => {
			try {
				let chunk = new Uint8Array(data)
				if (!introChecked) {
					introChecked = true
					const isIntro =
						chunk.length >= STREAM_HEADER.length && STREAM_HEADER.every((b, i) => chunk[i] === b)
					if (!isIntro) {
						socket.close(4001, 'missing stream intro')
						return
					}

					chunk = chunk.subarray(STREAM_HEADER.length)
				}

				for (const frame of reassembler.push(chunk)) {
					if (!cipher) {
						if (responder.peerIdentityKey === undefined && frame.length > 0 && !socket._handshakeStage) {
							socket._handshakeStage = 'hello'
							const serverHello = responder.acceptClientHello(frame)
							socket.send(frameMessage(serverHello))
							continue
						}

						const finish = responder.acceptClientFinish(frame)
						connection.clientPayload = finish.clientPayload
						clientPayloads.push(finish.clientPayload)
						cipher = responder.transport()
						if (onHandshake !== undefined) {
							try {
								onHandshake(connection)
							} catch {
								// Observation must never break the rig.
							}
						}

						continue
					}

					const plain = cipher.decrypt(frame)
					const node = decodeNode(plain)
					connection.receivedFrames.push(plain)
					receivedFrames.push(plain)
					connection.receivedNodes.push(node)
					receivedNodes.push(node)
					if (onStanza !== undefined) {
						try {
							onStanza(node, connection)
						} catch {
							// Observation must never break the rig.
						}
					}

					const reply = script !== undefined ? script(node, connection) : node
					if (reply !== undefined) {
						socket.send(frameMessage(cipher.encrypt(encodeNode(reply))))
					}
				}
			} catch {
				socket.close(4002, 'rig protocol error')
			}
		})
	})

	return {
		url: `ws://127.0.0.1:${port}`,
		rootPublicKey: rootPair.publicKey,
		serverIdentity,
		/** Every decrypted inbound node, in arrival order, across connections. */
		receivedNodes,
		/** Raw decrypted frame bytes aligned index-for-index with receivedNodes. */
		receivedFrames,
		/** ClientPayload bytes from each completed handshake, in order. */
		clientPayloads,
		/** One entry per accepted socket, in accept order. */
		connections,
		/** Push a stanza to every open connection through its cipher. */
		sendNode(node) {
			const open = connections.filter((connection) => !connection.closed)
			if (open.length === 0) {
				throw new Error('rig has no open connection to send to')
			}

			for (const connection of open) {
				connection.sendNode(node)
			}
		},
		async close() {
			for (const client of wss.clients) {
				client.terminate()
			}

			await new Promise((resolve) => wss.close(resolve))
		}
	}
}
