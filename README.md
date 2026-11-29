# @aunucore/baileys

AunuCore's third-generation WhatsApp Web protocol library: written
independently from a behavioural protocol specification, with a layered
kernel — transport, stanza codec, session/pairing, the Signal protocol
behind a provider interface, LID-first identities, and typed domain
services on top of a typed event bus.

**Status: released as `@aunucore/baileys` 3.0.2.** The design
specification lives in `spec/`; the engineering notes live in
`WORKLOG.md`.

## What's new in 3.0.2

A maintenance release fixing verified defects across the Signal store,
session recovery, media upload, group retry receipts and the transport
layer: save boundaries in the in-memory Signal store now reject
malformed identity, session, pre-key and sender-key records at the
boundary instead of failing later at load; a session reset after a
decrypt failure now builds its recovery bundle before resetting, so a
failed bundle build aborts without a destructive reset; media upload
responses are size-bounded (1 MiB); group retry receipts after a
sender-key rotation no longer silently drop non-requesting members;
and a deep scan hardened media-key derivation, custom upload-host
handling, provisional pairing markers across restarts, sender-key
migration ranges, the WebSocket inbound size cap (16 MiB) and frame
reassembly.

New surfaces: the AI rich tag card (`richTagCard` content kind) with
a golden-vector test, and history-sync on-demand requests that reject
unrecorded wire shapes by name instead of silently dropping them.

## What's new in 3.0.1

A maintenance release fixing 25 verified defects across the services,
Signal provider, pairing machine, media pipeline and the Baileys
auth-state migration converter, including: group notifications now
dispatch on the wire type the server actually sends; peer bundle
signed-pre-key signatures are cryptographically verified before a
session is built; sender addresses are canonicalised (LID ↔ phone
number) before decryption; the pairing attempt budget now follows the
specified 10-minute window semantics and persists across restarts;
failed group decryption no longer consumes message keys in stores that
return live references; migration output addresses are normalised so
the provider finds migrated sessions and sender keys.

New surfaces: a rich-message primitive compiler with a pending-edit
flow, a Meta AI msmsg decryptor feeding the `messages.meta-ai` event,
an encrypted message-edit decryptor, a media-download readiness
inspector, payment reminder / split-payment builders, a public
`client.switchPairingChannel(mode)` for switching between QR and
pairing-code flows mid-attempt, and a decrypt-failure escalation event
(`messages.decrypt-failure-escalation`) after repeated failures from
one peer.

## Consumption (dual package)

The package builds as both ESM and CommonJS, with full type declarations
for both:

```js
// ESM / TypeScript
import { encodeNode, decodeNode } from '@aunucore/baileys'
```

```js
// CommonJS
const { encodeNode, decodeNode } = require('@aunucore/baileys')
```

Per-layer subpaths are also exposed: `@aunucore/baileys/codec`,
`@aunucore/baileys/transport`, `@aunucore/baileys/session`,
`@aunucore/baileys/signal`, `@aunucore/baileys/bus`,
`@aunucore/baileys/diagnostics`, `@aunucore/baileys/migration`.

Dual-package note: because Node can load the ESM and CJS copies in one
process, this library keeps no module-level singleton state — all state
lives in instances created by the consumer.

## Development

```bash
npm install
npm run build   # tsc ESM + tsc CJS + postbuild (one command)
npm test        # build + node --test + type-resolution checks
```

All tests run offline against the project's own fake-server rig.

## License

AGPL-3.0 — see `LICENSE`. Third-party components actually used are
recorded in `NOTICE`.
