# aunucore-v3 (working codename)

AunuCore's third-generation WhatsApp Web protocol library: written
independently from a behavioural protocol specification, with a layered
kernel — transport, stanza codec, session/pairing, the Signal protocol
behind a provider interface, LID-first identities, and typed domain
services on top of a typed event bus.

**Status: local development, not yet released.** The name above is a
working codename; the final product name has not been chosen yet and this
package has not been published to any registry. The design specification
lives in `spec/`; the engineering notes live in `WORKLOG.md`.

## Live field test

On 9 December 2026 this library was attempted live for the first time:
a production bot session from the previous major line was migrated to
v3.0.10 with the built-in migration converter (no re-pairing) and run
through a classic-API compatibility adapter. The bot never connected —
the log repeated a disconnect cycle about a hundred times, and it was
rolled back to the previous line, which reconnected on the same
session.

The diagnosis isolated the failure to the WebSocket upgrade: the
default transport factory sent no `Origin` header, and the gateway
refuses the upgrade before the Noise handshake starts. Migration, the
login payload and the handshake cryptography were all proven sound by
an offline reproduction of the exact live path. The defect is filed
internally as HB-962 (HIGH) and is fixed in this tree for the next
release: the default factory now sends
`Origin: https://web.whatsapp.com`, a `headers` client option merges
host headers over it, and a regression test drives the client against
an Origin-enforcing loopback server. The full record — setup, log,
ruled-out causes, probe evidence and current status — is on the
[Live Field Test](https://docsjs.aunucore.eu.cc/field-test) docs page.

## Consumption (dual package)

The package builds as both ESM and CommonJS, with full type declarations
for both:

```js
// ESM / TypeScript
import { encodeNode, decodeNode } from 'aunucore-v3'
```

```js
// CommonJS
const { encodeNode, decodeNode } = require('aunucore-v3')
```

Per-layer subpaths are also exposed: `aunucore-v3/codec`,
`aunucore-v3/transport`, `aunucore-v3/session`, `aunucore-v3/signal`,
`aunucore-v3/bus`, `aunucore-v3/diagnostics`, `aunucore-v3/migration`.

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
