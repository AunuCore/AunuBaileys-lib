# @aunucore/baileys

AunuCore's third-generation WhatsApp Web protocol library: written
independently from a behavioural protocol specification, with a layered
kernel — transport, stanza codec, session/pairing, the Signal protocol
behind a provider interface, LID-first identities, and typed domain
services on top of a typed event bus.

**Status: released as `@aunucore/baileys` 3.0.10.** The design
specification lives in `spec/`; the engineering notes live in
`WORKLOG.md`.

## What's new in 3.0.10

The full post-3.0.9 verified maintenance queue: 122 findings
across the Signal mirror, session loading, messages, client
and pairing, media, groups and chats, business, contacts,
privacy and the kernel services. This release also ships
the one queue item that 3.0.9 missed: the group sender-key
iteration guard whose absence could park a distribution at
the maximum key id and brick the chain on the next use.

In the Signal engine, the pre-decrypt validation mirror
(HB-609) is extended again: further message forms, facets
and trim arms are now validated where they appear before
the engine touches them, so malformed ciphertext is
classified as a validation failure instead of being
counted as a decrypt failure that strikes and escalates
against a healthy peer. The load-time session guards
(HB-636) are completed across their remaining facets:
loading, restoring and migrating stored session and
identity material now rejects corrupt, truncated,
wrong-length and wrongly-typed records with structured
errors instead of trusting them into the engine, the
migration converter rejects 32-byte keys it cannot
represent, and group key-id and session-state mismatches
found at load time classify cleanly instead of surfacing
as decrypt failures later.

Identity reseed is redesigned around the race proven
after 3.0.9 shipped: a reseed sweep and an in-flight peer
decrypt or encrypt no longer run on uncoordinated chains,
so a save landing after the sweep can no longer resurrect
a session the sweep just removed and trap the peer in
Bad MAC failures; the same coordination covers the
related pairing, socket and session facets in this
queue, including the finish and restore paths that could
previously overwrite fresher state with a stale snapshot.

On the message path, caller-input errors raised before
any frame is built — malformed content, wrongly-typed
identity input, a group send without members, and an
invalid message secret or bundle — are now uniformly
excluded from dead-letter recording, so a caller's own
mistake is reported as the structured error it is and
never masquerades as a delivery failure; the remaining
message-service facets in this queue tighten retry,
duplicate, relay and receipt handling on the same
principle of classifying a failure where it actually
happens.

The client, pairing and socket layer gains its share of
the boundary validation work (HB-933 to HB-942 and their
neighbours): values arriving from the wire, from stored
state and from host callbacks are checked for shape,
finiteness and range at the boundary they cross, the
host-callback hardening in the kernel services
(HB-676) is extended so a throwing, missing or
wrongly-typed host port can no longer escape as a raw
error, corrupt a teardown, or leave a promise orphaned,
and session, pairing and socket state transitions refuse
stale or out-of-order completions instead of overwriting
live state.

Media upload and download are refreshed across their
remaining facets: resume, retry, host selection and
size and type checks follow the serving host and the
bytes actually received, stale upload state is not
reused after a refresh, and malformed media metadata
is rejected with structured errors instead of being
coerced into plausible-looking values.

Groups, chats, business, contacts and privacy close
the queue: group and chat metadata writes are guarded
against stale in-flight results resurrecting invalidated
entries, contact and privacy service calls validate
their identifiers (including the HB-934 and HB-935
jid guards) before any query is built, business calls
validate their inputs at the same boundary, and the
remaining kernel and miscellaneous services receive
the same treatment — guarded dereferences, bounded
collections, sanitised numeric configuration and
structured errors throughout, each fix carrying a
regression test that fails without it.

## What's new in 3.0.9

The full post-3.0.8 verified maintenance queue: 69 findings
across the Signal mirror, message, client, media, group,
newsletter, business and store surfaces. In the Signal
engine, the pre-decrypt validation mirror is now unified:
every required field is validated where it appears —
duplicate fields are rejected outright, required bytes
fields must be wire-type 2 and non-empty, key fields must
pass the existing public-key check (33 bytes, 0x05
prefix), and required scalar fields must be varints (with
the pkmsg field 6 required non-zero); the inner pkmsg
field 4 is now mirror-decoded as well, and two state-based
pre-checks run before the engine touches a message — a
pkmsg field 2 naming a session whose base key is ours is
refused, and a message counter past the stored receiving
chain plus 2000 is refused. Group key-id mismatches and
chain jumps over the maximum now classify as
`signal/no-sender-key` instead of decrypt failures. The
group-distribution ceiling guard is now complete on all
three arms: a fresh distribution, a rotation, and a
same-keyId re-delivery parked within the jump window of
the maximum iteration are all refused as invalid
distributions instead of bricking one inbound chain.

On the message path, each tracked send now has a
per-send timeout (30 seconds by default, configurable
via `sendTimeoutMs`); address changes are revalidated
after the lock wait and immediately before the stanza
leaves; the duplicate guard now covers device-stripped
address forms on both the send and retry-receipt sides;
the retry-receipt chain is bounded per peer (1,000
chains, 500 receipts each, with an overflow event); a
stale registration id resets the peer before the bundle
is injected; a base-key collision resets the session at
the retry cap; a successful group send resets the retry
count for every member it carried; and restart-durable
deduplication now consults the persistent message store
after the in-memory check misses, so a redelivery after
a restart is deduped instead of struck. The committed
check and the send-side duplicate guard both read the
inbound record explicitly now, so an id collision between
our outbound record and a peer's inbound message can no
longer hide the inbound side — while a retry receipt for
a colliding id is still answered with a re-send of our
message, and the retry-receipt lookup now scans every
spelling of the peer chat until it finds our outbound
record. A group send whose credentials cannot be read
fails early with a structured `messages/no-credentials`
instead of attempting a sender-key distribution to
ourselves and dying with a misleading no-session dead
letter.

On the client, synchronous throws from host ports are
now wrapped as structured session errors instead of
escaping raw; the handshake revalidates that the
transport is still attached after connect and after
every handshake send; `detachTransport` snapshots its
unsubscribe list and clears the slots before invoking
them, so a throwing or missing unsubscribe can no
longer abort a teardown; a close from a detached
transport is ignored, so a ghost close can no longer
kill the live session on the replacement transport.
The Noise constructors validate their required fields
up front, the pairing-code alphabet is now WhatsApp's
Crockford Base32, an orphaned pairing window restores
from the moment of restore instead of locking failed
forever, and a second close during `end()` no longer
emits a duplicate `'close'` event. A low pre-key count
notification now triggers a mid-connection
replenishment, and the pairing version memo is cleared
on closeless handshake failures as well as on drops.

Media downloads gained four resume validations — a 206
without Content-Range is refused, a 200 restart whose
total contradicts the known total is refused, a 206
answering a request without Range is treated as a
segment, and a same-host downgrade to http is refused —
plus a wall-clock deadline that ends the bounded-body
read hang on empty or valueless streams, a re-review of
already-tried hosts after an auth-refreshing
force-refresh, and a download cap that follows the
serving host after a redirect, with the oversize
verdict charged to the serving host so a roomy host is
actually tried. View-once downloads resolve the quoted
message lazily, only when the direct copy is not
sufficient.

Groups, newsletters, business and the store close the
queue: newsletter metadata and insight values are
parsed strictly instead of collapsing into fabricated
zeros; unparseable group creation times, ephemeral
durations and encryption keys are omitted instead of
collapsing to zero; bare reaction and participant
notifications are skipped; `settingUpdate` no longer
drops `memberAddMode`; group metadata carries a
per-key write sequence so a stale bulk result can no
longer overwrite a fresher single fetch, roster and
size stay fresh after add/remove notifications, and an
invalidation or merge now retires the in-flight
single-fetch ticket so a late fetch can no longer
resurrect a dropped entry or overwrite a merged one.
Business catalog calls validate every product field
(including finite prices) instead of silently
stringifying or dropping them; `profilePictureUrl`
validates its jid up front; the single-file auth-state
factory now forwards `fileLockTimeoutMs` (with a
future-mtime lock-steal tolerance and a deadline on
lock acquisition); and `persistWrite` cleans up its
temp file on every exit path, with a cold-load sweep
that only removes temps whose writer process is dead.

## What's new in 3.0.8

The full post-3.0.7 verified maintenance queue: 73 findings
across the message, Signal, group, newsletter, media, client
and store surfaces. On the message path, the retry-receipt
chain is serialized only for genuine retry receipts, the
duplicate guard now considers alternate id forms and rejects
inbound id collisions explicitly, decrypt-failure state
survives bounded-map eviction through a second retention
tier, group sender-key decryption falls back across
alternate address forms, a missing session on the second
encrypt is re-mapped instead of failing, broadcast read
receipts carry their participant again, and a media verdict
bug that misclassified keyless plaintext media is fixed for
real this time (it had been reported fixed in 3.0.7 without
the code ever landing).

In the Signal engine, the pre-decrypt validation mirror is
completed: structurally valid pre-key envelopes that carry
no message field, ratchet bodies with an incompatible
version byte, and bodies too short to hold a MAC are now
refused as validation failures instead of being counted as
decrypt failures against a healthy session, and a ciphertext
with no type attribute is a validation failure rather than
a strike. An identity re-seed now drops the sessions and
peer pins bound to the old identity, a failed re-seed rolls
back cleanly and can be retried, superseded signed pre-keys
are re-minted by enumeration instead of probing the whole
id space (with the scan yielding to the event loop),
pre-key id ranges are validated at both ends, a corrupt
stored high-water mark heals through the provider mint
paths, seed-range pre-key ids a previous process life handed
out are never re-minted after a restart, and a delayed
message on the oldest session of an over-cap record still
repairs the live session.

Group and chat services emit the normalized group id on
every mutator event, a group that was created or joined
successfully is no longer lost when the success response is
malformed — the error now carries the facts needed to
recover it — chat modification validates every key before
applying any of them, a partially applied group setting
update reports exactly the confirmed subset, batched
participant updates carry the successful outcomes on the
error when a later batch fails, notification counters are
parsed strictly instead of collapsing into fabricated
zeros, and device-change notifications only fire for real
device changes. Newsletter message fetches validate the
channel address up front, subscriber counts are parsed
strictly, presence subscriptions are atomic and validate
their address, and business catalog calls refuse non-array
inputs with structured errors instead of raw `TypeError`s.

Media downloads enforce the size limit per host instead of
only against the first host, resumed downloads validate the
206 range start and refuse a total that shrank below the
bytes already held, and redirects are re-checked against
the media host allowlist on both the download and upload
paths. View-once downloads treat an empty-string locator as
no locator and reject media keys of the wrong length with
the correct error. On the client, a tracked send can no
longer consume a Noise nonce for a frame that never reaches
the transport, an expected transport close that is not an
explicit end now rejects pending queries and recovers the
session, a second concurrent `end()` shares the in-flight
teardown, the pairing version memo is cleared on every
transport drop, unrecognized pairing modes are refused at
construction, and a reconnect loop whose socket throws
while subscribing is treated as a failed attempt instead
of dying silently. Injected host callbacks — sleep, clock
and fetch functions supplied by the embedding application —
are validated and their failures surface as structured
errors across the media, newsletter, message and pairing
paths.

## What's new in 3.0.7

The full post-3.0.6 verified maintenance queue: 87 findings
across the message, Signal, session, group, media and auth-state
surfaces. On the message path, pre-send validation failures are
no longer recorded as dead letters, retry and decrypt-failure
state survives bounded-map eviction through a two-tier retention
scheme, and disposed services no longer emit events or receipts.
In the Signal engine, host-store read failures now surface as
`signal/store-failed` instead of being misreported as decrypt
failures, the retired sender-key list cap rises from 8 to 64,
and an identity re-seed at pairing completion re-mints the
signed pre-keys the old identity signed, so previously issued
key ids stay usable instead of failing as corrupt.

Boundary validation is now uniform across the domain services:
constructors and options that used to throw raw `TypeError`s
deep inside a call — the IQ client and the services built on it,
presence, polls, chats, groups, contacts, the status and version
stores, the auth-state factories and the SQL key-value store —
fail up front with structured errors. Group ids are normalized
at one choke point on read and write paths alike, and a bulk
group fetch no longer discards a newer single-fetch cache
ticket. View-once downloads recover from corrupt or incomplete
stored media credentials through the recent-message store, OGG
pages split correctly past 255 segments, the sticker size cap
is re-checked after EXIF stamping, and server-supplied counters
(MEX quota, disappearing mode) are parsed strictly instead of
collapsing into fabricated zeros. Pairing-code requests can no
longer overwrite credentials registered by a completed QR
pairing, pre-key uploads are bounded so a never-settling host
callback cannot wedge the pipeline, pairing timeouts are
clamped against timer overflow, and a corrupt pre-key
high-water mark now heals itself on save.

## What's new in 3.0.6

Full VoIP signalling and sticker support, plus the rest of the
verified maintenance queue. Incoming call stanzas are now parsed
into normalized call events (offer, preaccept, transport,
relay-latency and terminate reasons — a terminate with
`reason="timeout"` surfaces as a timeout), acknowledged with a
proper `<call>` ack, and tracked by a local call state machine
(ringing / accepted / missed / rejected / ended, with timestamps,
durations and a bounded missed-call timer). `createCallLink`
mints audio and video call links, and scheduled-call creation and
edit messages are supported at the protocol layer (Message fields
61 and 65). Outbound call control (offer / accept / terminate) and
the media plane stay behind the host port — their wire grammar is
not part of the recorded protocol surface.

Stickers graduate to a general toolkit: a WebP EXIF writer and
reader for pack metadata (`buildSticker` / `sendSticker` with
pack id, name, publisher and emojis, plus the shared
`sound-sha256` payload), sticker size probing for VP8 / VP8L /
VP8X / animated WebP, and Lottie sticker flags (`isLottie`,
Message field 21) on the send and receive paths.

Also in: PDO resend-key enumeration, an OGG/Opus code-3
repacketizer, the receive side of channel status, group
`bot_product` and `encryption_keys` parsing — and the full batch
of verified fixes: media direct-URL placeholder folding, the
auth-state snapshot race, throwing-`creds()` send paths, the
duplicate-id send race, unvalidated transport factories and
unbounded reconnect awaits, `seedIdentity` serialization against
identity bootstrap, signed pre-key record validation, and
`newsletterBatchAction` action validation.

## What's new in 3.0.5

The full post-3.0.4 maintenance queue in one release: over 110
verified fixes and addenda across the session, message, group,
media, Signal and auth-state surfaces — every finding filed up to
the moment of release is in. Host-supplied nulls are now rejected
with structured errors at every public boundary instead of escaping
as raw `TypeError`s — null ports, stores, buses and senders across
the app-state patcher, notifications, messages, media, pairing and
noise machines, and the Signal provider's peer reset. Group Signal
paths wrap store failures as `signal/store-failed` end-to-end, and
retired sender-key ids are now persisted across restarts instead of
living only in memory. Sound stickers graduate to a full production
pipeline (`buildSoundSticker` / `sendSoundSticker`) with the
`sound-sha256` WebP EXIF stamp byte-compatible with the 2.x line,
and `stickerAudio` content keeps its mentions and quotes instead of
dropping them. Channels reach full send parity with chats: buttons
(including the native `cta_url` / `cta_copy` actions), rich
responses and tag cards, stickers and sticker packs, polls, and
sound stickers can now all be published to a newsletter channel.
New surface: chat themes as a content kind,
newsletter channel-status publishing, resumable media downloads,
the native-flow button registry (35 names), a status store, and a
recent-message cache with placeholder resend. The regression suite
also stays green on Node 20 CI again. Test suite: 1633 tests, all
passing offline.

## What's new in 3.0.4

A patch release completing the 3.0.3 maintenance line. On top of
everything in 3.0.3, Signal store failures inside an atomic pre-key
decrypt are now separated from decrypt failures end-to-end: a failed
one-time pre-key removal after a successful decrypt, and a failed
session-record write inside the decrypt, both surface as
`signal/store-failed` with the plaintext preserved — and a pre-key
removal is deferred while its session write is failing, so a store
flake can never strand a peer. Group setters validate their inputs
at the boundary (ephemeral durations must be 0–90 days; wrong-typed
settings are rejected instead of being sent as the opposite wire
value), a newsletter vote now fails structurally when the port does
not acknowledge it instead of issuing a success receipt, and native
URL and copy-code buttons are encoded with their recorded wire
shapes. Test suite: 1344 tests, all passing offline.

## What's new in 3.0.3

A maintenance release fixing 132 verified defects and gaps. The headline fix
is the client payload: the login and pairing payloads are now
composed in the complete wire layout the server actually decodes
(the previous layout decoded incorrectly server-side, which could
fail the handshake for both registered logins and fresh pairings),
verified byte-for-byte against golden vectors; routed connections
now authenticate the noise handshake with the correct prologue.
The client also resolves the WhatsApp Web version at connect time
from live sources and cross-validates them — a stale source that
labels itself "latest" can no longer win over the live revision —
with a bundled floor of `[2, 3000, 1056665813]`, so connections no
longer depend on a static version pin.

This release also hardens the per-chat send/receive machinery
around dispose and restart (lock timers, detached locks, waiters
settled on dispose, no frames sent after disposal), stops a stale
frame-reassembler timer from closing a healthy reconnected
transport, keeps the auth-state capacity cap from evicting the
record that was just saved, and preserves per-participant ids in
group receipts. Media downloads now handle unencrypted media
(plain hash equal to encrypted hash) and a new Group History
download type. Newsletters gain metadata query-id rotation plus
insights and pending-invites queries. New message envelopes
(lottie sticker, audio sticker, group mention, spoiler) are
unwrapped and classified, mentions are reconciled between PN and
LID forms on send, and legacy button/list messages are converted
to native-flow cards automatically on send.

Across the services: zero-length key material is rejected at every
save boundary; pre-decrypt validation failures (unknown ciphertext
kind, empty body) no longer count toward session recovery, so a
healthy session is never reset by malformed input; dispose now
stops service timers and in-flight retries; iq responses are only
resolved when sender, namespace and type match the request;
ephemeral messages decrypt, commit and relay with their envelope
intact; group read receipts carry participant and timestamp;
signed pre-key generation is idempotent, so a re-mint can never
orphan a peer's first message; and media, migration, identity and
notification paths gained the bounds and guards their audits
specified. Test suite: 1325 tests, all passing offline.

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
`@aunucore/baileys/transport`, `@aunucore/baileys/session`, `@aunucore/baileys/signal`,
`@aunucore/baileys/bus`, `@aunucore/baileys/diagnostics`, `@aunucore/baileys/migration`.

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
