// Type-resolution consumer (CommonJS flavour, moduleResolution node16):
// the .d.cts declarations must resolve and type-check for CJS consumers.

import lib = require('aunucore-v3')
import codec = require('aunucore-v3/codec')

const node: lib.BinaryNode = { tag: 'a', attrs: {} }
const bytes: Uint8Array = lib.encodeNode(node)
const back: lib.BinaryNode = codec.decodeNode(bytes)
void back

const bus = new lib.TypedBus<{ ping: number }>()
bus.on('ping', (value: number) => void value)
bus.dispose()

const provider: lib.SignalProvider = new lib.UnconnectedSignalProvider()
void provider
