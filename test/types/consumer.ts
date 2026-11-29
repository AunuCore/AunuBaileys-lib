// Type-resolution consumer (ESM flavour, moduleResolution node16):
// importing the package and its subpaths must type-check strictly.

import {
	BoundedMap,
	IdentityMap,
	TypedBus,
	UnconnectedSignalProvider,
	decodeNode,
	encodeNode,
	type BinaryNode,
	type SignalProvider
} from '@aunucore/baileys'
import { decodeNode as codecDecode } from '@aunucore/baileys/codec'
import { backoffDelay } from '@aunucore/baileys/transport'
import { PairingMachine } from '@aunucore/baileys/session'
import { BlackBoxRecorder, type BlackBoxSnapshot } from '@aunucore/baileys/diagnostics'
import { convertLegacyAuthState, type MigrationResult } from '@aunucore/baileys/migration'

const node: BinaryNode = { tag: 'a', attrs: { zz: '1@s.whatsapp.net' } }
const frameBytes: Uint8Array = encodeNode(node)
const roundTripped: BinaryNode = codecDecode(frameBytes)
void decodeNode(frameBytes)
void roundTripped

const bus = new TypedBus<{ ping: number }>()
const off: () => void = bus.on('ping', (value: number) => void value)
off()
bus.dispose()

const provider: SignalProvider = new UnconnectedSignalProvider()
void provider.kind

const map = new BoundedMap<string, number>({ maxEntries: 4 })
map.set('k', 1)
const value: number | undefined = map.get('k')
void value

const identity = new IdentityMap(10)
identity.link('1@s.whatsapp.net', '1@lid')
const pn: string | undefined = identity.pnFor('1@lid')
void pn

const delay: number = backoffDelay(2)
void delay

const machine = new PairingMachine()
const state: string = machine.state
void state

const recorder = new BlackBoxRecorder()
const snapshot: BlackBoxSnapshot = recorder.snapshot()
void snapshot
recorder.dispose()

const migration: Promise<MigrationResult> = convertLegacyAuthState('/nonexistent')
void migration
