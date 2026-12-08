# FIX-ALL POST-3.0.1 — Session Report

Session: 29 November 2026 (order: Aunu, 13:01 WIB "fix batch: semua antrean
terbuka"; expansion 13:03 WIB "langsung fix semua" adding O-1470-A facet (a)
and Phase 2 feature deltas). Tree: `~/workspace/aunucore-v3` (local source
tree, not a git repo). No version bump, no publish, no GitHub/npm/publish-copy
changes — source tree only.

## Final combined gate (coordinator-run, not worker claims)

- `npm run build` — 0 errors (dual ESM + CJS + postbuild).
- `npm test` — **899/899 PASS** (baseline 563 → 697 after Phase 1 → 899 after
  Phase 2), 0 fail / 0 cancelled / 0 skipped.
- `npm run test:types` — clean.
- Forbidden-name sweep over `src/`, `test/`, `spec/`, `NOTICE` — NIL (only
  false-positive matches on the generic English word "package").

## Tallies

- Phase 1 (bug batch, 59 items): **58 FIXED, 1 PARTIAL** (D-1475-A wiring).
- Steer addition: **O-1470-A facet (a) FIXED** (owner decision 29 Nov 2026).
- Phase 2 (33 delta classes): **7 SELESAI/FIXED, 15 PARTIAL, 11 DEFERRED**
  (counting D-1481-D as one class whose 10 constructors are all DEFERRED,
  and D-1481-H DEFERRED; see per-delta table).

Every fix ships a regression test; worker briefs required each test to be
proven failing on the pre-fix code before the fix was applied (per-worker
evidence in their handoffs; the coordinator re-ran the FULL suite at each
gate: 697/697 after Phase 1, 899/899 combined).

---

# PHASE 1 — BUG BATCH

## A. Mega numbers HB-571..HB-606 (36)

| Item | Status | Files | Regression evidence |
|---|---|---|---|
| HB-571 transport force-close race + dispose handle leak | FIXED | `src/kernel/transport/ws-transport.ts` | `test/fixpost-transport.test.mjs` 4/4, all failed pre-fix |
| HB-572 constructor throw bypasses onClose/reconnect | FIXED | `ws-transport.ts` (shared `emitClose`) | same file |
| HB-573 codec `readString` recursion without depth cap | FIXED | `src/kernel/codec/decode.ts` (`codec/depth-exceeded` at MAX_NODE_DEPTH 512; note: nesting ≥512 now rejected, aligned with the cap) | `test/fixpost-codec.test.mjs` 11/11 |
| HB-574 JID leading-zero device roundtrip | FIXED | `src/kernel/codec/encode.ts` (canonical device text required for AD_JID at the encoder gate; `parseJid().device` stays `number`, pinned downstream) | same |
| HB-575 INTEROP_JID greedy server read | FIXED | `decode.ts` (bounded re-decode, `MAX_INTEROP_RETRIES` 32; inherently ambiguous frames still parse greedy — documented limit) | same |
| HB-576 pairing challenge reissue caps (QR 6 / code 3, spec §10) | FIXED | `src/kernel/session/pairing.ts`, `src/client/client.ts` (`session/challenge-reissue-exhausted`; counters survive channel switch, re-arm on handshake-done) | `test/fixpost-session.test.mjs` 16/16 |
| HB-577 SignalProvider serial chain + identity bootstrap without timeout | FIXED | `src/signal/engine-provider.ts` (`DEFAULT_OPERATION_TIMEOUT_MS = 30_000`, `signal/lock-timeout`; underlying op not cancelled, caller wait bounded) | `test/fixpost-signal.test.mjs` 9/9 |
| HB-578 migration converter destination-key collisions | FIXED | `src/migration/convert.ts` (first-wins + per-file `rejected` report; summary counts distinct applied keys) | `test/fixpost-migration-collisions.test.mjs` |
| HB-579 migration filename numbers unsanitized | FIXED | `convert.ts` (safe-integer 0–255 device; pre-key ids `/^\d+$/` ≤ 0x7fffffff) | `test/fixpost-identity.test.mjs` (17/17 with collisions file) |
| HB-580 `handleBotMsmsg` before dedup/commit/receipt | FIXED | `src/services/messages.ts` (split decrypt/announce; combined stanza announces only after main-path order; bot-only stanza runs its own locked §3 order) | `test/fixpost-messages.test.mjs` |
| HB-581 rich citations/entities `[]` rejected | FIXED | `src/services/rich-message.ts` (empty = valid no-op) | `test/fixpost-messages-content.test.mjs` |
| HB-582 `parseRichEdit` empty key + non-rich content | FIXED | `rich-message.ts` (builder `validateKey` parity, invariant D) | same |
| HB-583 poll options unbounded | FIXED | `src/services/message-proto.ts` (`MAX_POLL_OPTIONS = 64`, `content/invalid-poll-options`) | same |
| HB-584 notification fabricates joinApprovalMode/ephemeralDuration | FIXED | `src/services/notifications.ts` (no emit when absent on wire; explicit `not_ephemeral` still emits 0) | `test/fixpost-groups.test.mjs` 20/20 (13 defect tests failed pre-fix, 7 controls passed) |
| HB-585 partial thread_metadata kills flat newsletter fields | FIXED | `src/services/newsletter.ts` (per-field independent fallback) | same |
| HB-586 presence without `type` attr dropped | FIXED | `src/services/presence.ts` (missing type = available) | same |
| HB-587 group chatstate ignores `participant` | FIXED | `presence.ts` | same |
| HB-588 chatModify multi-key applies only first branch | FIXED | `src/services/chats.ts` (apply ALL keys in order; unrecognized-only still rejects) | same |
| HB-589 toggleEphemeral/joinApprovalMode/memberAddMode no `groups.update` emit | FIXED | `src/services/groups.ts` | same |
| HB-590 participantsUpdate empty list resolves [] without query | FIXED | `groups.ts` (structured reject like favoritesPatch, 0 queries sent) | same |
| HB-591 onWhatsApp silently drops unanswered numbers | FIXED | `src/services/contacts.ts` (explicit `{jid, exists:false, verified:false}`; optional `verified?` on result) | same |
| HB-592 MEDIA_PATH lookup without hasOwnProperty | FIXED | `src/services/media.ts` | `test/fixpost-media.test.mjs` 16/16 |
| HB-593 resyncCollection bypasses MAX_COLLECTIONS + unvalidated state adoption | FIXED | `src/services/appstate.ts` (shared `assertValidCollectionState`) | same |
| HB-594 invalid appstate operation → raw BigInt TypeError | FIXED | `appstate.ts` (own-key validation → KernelError) | same |
| HB-595 circular/BigInt Mex variables → raw JSON.stringify TypeError | FIXED | `src/services/iq.ts` (`queryMex` serializes inside try/catch → structured error) | same |
| HB-596 getOrderDetails fabricates `total: 0` | FIXED | `src/services/business.ts` (missing `<price>` → `service/invalid-response`) | same |
| HB-597 (+ KN-006 facet) BlackBox buildShape stores map keys verbatim | FIXED | `src/diagnostics/blackbox.ts` (schema-identifier-gated shape keys; non-schema keys under synthetic `$entry`, key never written; sensitive fragments extended: passphrase/mnemonic/bearer/cookie, normalized matching) | kernel/bus/diagnostics worker tests 17/17 new |
| HB-598 BlackBox attach() partial failure leaks first subscription | FIXED | `blackbox.ts` (validate-all-first + rollback) | same |
| HB-599 stale unsubscribe kills newer registration of same handler | FIXED | `src/bus/bus.ts` (per-registration unsubscribe records; same handler may register 2× independently — EventEmitter semantics) | same |
| HB-600 BlackBox attach() without event-name dedup | FIXED | `blackbox.ts` | same |
| HB-601 async listener errors reported after dispose() | FIXED | `bus.ts` (post-dispose settlements dropped) | same |
| HB-602 BoundedMap clock unsanitized, NaN → eternal TTL | FIXED | `src/store/bounded-map.ts` (`readNow()` sanitizes; NaN → fail-closed expiry) | same |
| HB-603 send retry budget deviates from spec §7 | FIXED | `messages.ts` (`MAX_SEND_ATTEMPTS` 3→5; backoff `min(1000 × 2^(n-1), 30_000)`; spec jitter NOT implemented as random jitter — recorded decision; sender-key distribution budget untouched) | legacy test updates listed below |
| HB-604 PN-only map wrong both ways | FIXED with owner-flagged sub-decision | `src/identity/identity.ts` (`PN_ONLY_CONTENT_KINDS` = exactly `{interactive, a2ui, buttons, list}`; album removed per catalog; **`rich-tag-card` REMOVED from the map — it has NO catalog entry and is referenced nowhere else in src/test/spec; invariant D forbids fabricating a golden vector; flagged as an owner decision**) | `test/fixpost-identity.test.mjs` |
| HB-605 dead-letter eviction without a record | FIXED | `messages.ts` (new event `messages.dead-letter-evicted: {entry}`; limit unchanged) | fixpost-messages |
| HB-606 cross-chat poll votes counted | FIXED with documented scope adjustment | `src/services/poll.ts` (vote ignored when `vote.pollKey.chat !== poll.chatId`; message-chat check deliberately NOT added — a legit legacy test sends a group vote via a paired 1:1 stanza and would break) | fixpost-messages-content |

## B. Mega facets (11)

| Item | Status | Note |
|---|---|---|
| CD-002→HB-507 `__proto__` attr key lost in decode | FIXED | `Object.defineProperty` on plain `{}` attrs (`Object.create(null)` rejected: golden tests deepEqual against `{}` literals) |
| SS-002→HB-558 future `windowStartedAt` freezes pairing window | FIXED | clamped to now in pruneWindow; attempts preserved one real window; creds.ts deliberately unchanged (shape validation only) |
| SS-004→HB-553 composeClientPayload raw TypeError on direct export path | FIXED | shape guards → `session/bad-credentials` / `session/bad-client-payload-options` |
| SG-002→HB-559 provider returns alias live store objects | FIXED | copy helpers at the provider boundary |
| SG-003→HB-550 TOFU pin written before init success, no rollback | FIXED | pin staged in bounded `pendingPeerIdentities`, committed only on success, dropped on failure; HB-410 fail-closed policy unchanged (control test passes) |
| ID-003→HB-560 migrated peer identity pins skip normalization | FIXED | `normalizePeerIdentityIdentifier` → canonical `name.device`; duplicates reported via rejected entry |
| MS-001→HB-533 1:1 retry receipt without fromMe check reflects inbound | FIXED | `stored === undefined \|\| !stored.fromMe` → `retry-not-found` |
| MS-002→HB-549 dedup keys written before PN↔LID mapping known | FIXED | `dedupKeysFor()` computes keys for ALL linked address forms; check + commit across all forms |
| MS-004→HB-555 group retry cap keyed by requester-controlled receipt id | FIXED | cap keyed `${groupId}:${requesterPeerId}` only — one coherent fix with the HB-555 run-1484 facet below |
| MD-002→HB-520 applyPatch accepts `<error>` result stanza | FIXED | `stanzaErrorOf` in applyPatch; error stanza no longer advances state |
| MD-009→HB-520 rejectCall resolves on undefined/non-iq response | FIXED | shape guard like the appstate sibling |

## C. Heartbeat numbers (5)

| Item | Status | Note |
|---|---|---|
| HB-567 (+ facet 2) persistent creds-load failure never consumes pairing budget → unbounded reconnect loop | FIXED | Decision: pre-attempt failures CONSUME the budget — `preAttempt` flag in doConnect, `consumePreAttemptFailure()` walks a legal edge then dispatches `attempt-failed`; covers credsStore.load reject + normalizeCredentials + normalizeLoadedCreds throws; exactly 5 loads → `failed`, `resetPairing()` reachable |
| HB-568 `<leave>` group notification child silently dropped | FIXED | `'leave'` added to PARTICIPANT_ACTIONS → emits `group-participants.update` |
| HB-569 `readProtoFields` without field-count cap | FIXED | `MAX_PROTO_FIELDS = 1024`, `session/bad-protobuf` |
| HB-570 peer reinstall permanently kills 1:1, no recovery path | FIXED | Recovery API `resetPeer(peerId)` on `SignalProvider` contract; optional store `removeSession?`/`removePeerIdentity?`; removes only that peer's 1:1 session + identity pin (incl. staged), preserves own identity/pre-keys/group sender-key state/other peers; idempotent; `signal/reset-unsupported` on stores without removal support. Identity-change notification handling = documented DEBT (0 hits for its wire shape in spec/+src/). HB-410 policy unchanged |
| HB-607 group-notification participants lid-only/phone_number-only dropped (+ facet 2) | FIXED | shared `participantIdOf` in `src/services/iq.ts`: jid → phone_number normalized to `@s.whatsapp.net` JID → lid; used in parseGroupNotification + request/member_tag branches + parseGroupNode; bare digits never leak as ids |

## D. Heartbeat facets (6)

| Item | Status | Note |
|---|---|---|
| HB-528 facet 3 pre-key high-water mark does not survive provider restart | FIXED | persisted via optional store slot `loadPreKeyHighWater?()`/`savePreKeyHighWater?()`; InMemory store implements; restart-on-same-store test; over-claim comment corrected |
| HB-522 addendum mediaHost allowlist bypassed by URL metacharacters | FIXED | new `parseMediaHost`: parse URL first, check the PARSED host; metachar inputs → `service/invalid-request`; plain foreign hosts still fall back to default per pinned HB-522 behavior |
| HB-558 facet (run-1483) loadPairingWindow throw silently resets pairing budget | FIXED | `credsLoaded = true` moved to AFTER successful `restorePairingWindow()` on all three paths |
| HB-555 facet (run-1484) group retry receipt without id escapes the cap | FIXED | merged into the MS-004 fix: cap keyed group+requester, always counted incl. no-id receipts; false in-tree comment corrected |
| HB-562 facet (run-1485) send() lock timeout leaves orphan sendWithRetry running | FIXED | Decision: tie lock fate to send settlement, NOT AbortSignal — caller still rejected at watchdog, but `lock.release()` deferred until `sendWithRetry` settles, exactly once; serialization proven (`maxActiveEncrypts` stays 1) |
| HB-338 facet (run-1487, SECURITY) engine prints full SessionEntry (root key + ephemeral private key + chain keys) to stdout on decrypt path | FIXED | prototype redaction (`inspect.custom` + `toJSON` on SessionEntry/SessionRecord prototypes installed in `engine-api.ts`); output now `Closing session: <SessionEntry [redacted]>`; console-muting rejected with written reason; node_modules untouched |

## E. Wiring (1)

| Item | Status | Note |
|---|---|---|
| D-1475-A receive-path wiring of `src/services/message-edit.ts` | **PARTIAL** (reasoned) | Receive-path hook `processEncryptedEdit()` added in handleIncoming post-commit (recognizes via `isEncryptedMessageEdit`, takes origin messageSecret from store, `decryptMessageEdit`, surfaces as `messages.update`, failures observable via `messages.decrypt-failure`). BUT the tree's proto parser records NO field number for the `secretEncryptedMessage` add-on (0 hits in parseCore + content catalog), so no currently-parseable stanza can carry it — the wire half is recorded debt with an explicit PARTIAL comment in code, not a silent stub |

## F. O-1470-A facet (a) — retry receipt on decrypt failure (owner decision 29 Nov 2026)

**FIXED.** Design: recovery triggers at the exact existing escalation
threshold crossing (`DECRYPT_FAILURE_ESCALATION_THRESHOLD` = 3) for 1:1 chats
only. Order on crossing: `messages.decrypt-failure` event → escalation event →
`await resetPeer(peerId)` (HB-570 primitive) → retry receipt (a `receipt`
stanza of type `retry`, a resend REQUEST — not a delivery/read ack; nothing is
acknowledged because nothing was committed). The success-path locked order
decrypt→commit→receipt is unchanged; below threshold: zero receipts, zero
resets. Counter + escalation event untouched (escalation still fires on the
4th, 5th, … failure of the same run). Reset failure (e.g.
`signal/reset-unsupported`) → new observable event
`messages.session-reset-failed` and NO retry receipt is sent. Groups are
excluded by design: `resetPeer` by contract preserves group sender-key state,
so it cannot rebuild what failed in a group, and dropping the sender's healthy
1:1 session for a sender-key failure would be destructive — reason written in
code + spec + pinned by test.

Spec changes (owner-authorized): `spec/send-receive-pipeline.md` §3 (new
bounded-exception subsection), §7 (trimmed-session bullet now states the 1:1
rebuild happens in-pipeline via `resetPeer` + retry receipt), §10 (our own
retry receipts use the same `receipt`/`retry` shape and are resend requests,
not acknowledgements).

Tests: new `test/fixpost-o1470a.test.mjs` 6/6 — written and run BEFORE the
implementation: (a) retry-receipt-at-threshold, (b)
redelivery-after-rebuild, and the reset-failure test FAILED pre-fix
(timeouts); controls passed. Post-fix all pass: failures 1–2 = no
receipt/no reset; failure 3 = `resetPeerIds === ['628222']`, recorded order
`['reset', 'retry-receipt']`, exactly 1 retry receipt; redelivery decrypts,
commits, gets a normal delivery receipt, no second retry receipt; success
control keeps commit→receipt order with no reset; group run escalates only.

### Legacy tests changed in Phase 1 (complete list, with reasons)

1. `test/fixall301-messages.test.mjs` — "O-1470-A: consecutive decrypt
   failures escalate at the threshold and the counter resets on success":
   the pinned assertion `port.receipts().length === 0` after 3 failures
   replaced with exactly 1 retry receipt for FAIL-3 +
   `resetPeerIds === [B_ID]` + zero DELIVERY receipts for uncommitted
   messages. Reason: this is the pinned test the 3.0.1 report proved in
   conflict with facet (a); the owner's 29 Nov 2026 decision authorizes the
   change. The counter-reset-on-success half is unchanged. The file's
   `StubSignal` stub gained a recording `resetPeer` (it previously did not
   implement the contract primitive the recovery path now calls).
   Checked and deliberately NOT changed: `test/messages.test.mjs` (single
   random failure = below threshold, still zero receipts) and
   `test/fixpost-messages.test.mjs` HB-580 bot-only case (bot path never
   enters the counter, still zero receipts) — both pass as-is and pin the
   precision of the change.
2. `test/followup-messages.test.mjs` — HB-526 test `trackedCalls` 3→5.
   Reason: HB-603 aligned the send budget to spec §7 (5 attempts).
3. `test/massive-hb533-addendum.test.mjs` — `droppedTracked` 9→15 (3
   distribution sends × 5 attempts, same HB-603 reason); and the HB-533
   addendum test's second half rewritten + retitled "+ MS-001" (the old
   test pinned exactly the behavior MS-001 declares a bug; envelope
   assertions on the inbound commit kept intact).
4. `test/platform-hunt.test.mjs` — "the Bagian 9 exception is only via the
   explicit recorded opt-in": contentKind `album` → `buttons`. Reason:
   HB-604 removed `album` from the PN-only set (catalog gives album
   chat-mode addressing, so it is never held); the test's intent (the
   opt-in exception path for PN-only content) is preserved using `buttons`,
   a kind that remains PN-only per catalog. Coordinator adjudication,
   recorded here.

No other legacy tests were changed in Phase 1.

---

# PHASE 2 — FEATURE DELTAS (33 classes)

Method (all workers): catalog entry + golden vector BEFORE implementation
(invariant D), written to per-worker fragments under
`spec/catalog-fragments/` and merged into `spec/content-catalog.md` by the
coordinator after the gate. Implementations come from recorded protocol
facts only — donor code was never ported; unrecorded shapes are
PARTIAL/DEFERRED in writing, never invented. New modules were wired into
the barrels centrally by the coordinator (`src/services/index.ts`,
`src/store/index.ts`, `src/kernel/session/index.ts`), plus the `./voip`
subpath in `package.json` and the auth-driver entry in `NOTICE`.

Phase 2 tests: 202 new tests across 10 files, all passing in the combined
899/899 gate.

| Delta | Status | Files | Evidence / deferred parts |
|---|---|---|---|
| D-1481-A auth-state backends | **FIXED** | `src/store/auth-state.ts`, `test/phase2-auth-proto.test.mjs` (16/16) | One `AuthKeyValueStore` contract + `makeAuthStateFromStore` adapter mapping CredsStore/PairingWindowStore/SignalStore with `<namespace>:` prefixes. Single-file backend fully in-tree (atomic temp+rename writes, `auth-state/corrupt-file`). Sqlite/mysql/postgres/mongo/redis over minimal host-injected client interfaces — NO new hard dependency; NOTICE entry added. One further recorded factory outside the six assigned is DEFERRED (recorded in the fragment). |
| D-1481-B scheduled messages | **PARTIAL** (local surface complete; server wire DEFERRED) | `src/services/scheduled.ts`, `test/phase2-scheduled.test.mjs` (25/25 with C) | All recorded facts implemented + proven: reveal-key AES-256-GCM roundtrip, envelope encode/decode, cap 30/chat enforced, max 1 media, windows 600 s–14 d chat / 600 s–30 d newsletter validated at exact bounds, NACK 419 → `scheduled/nack-419`, 3 golden vectors from the tree's own encoder. Server stanza layout is NOT recorded in recon → send path DEFERRED in writing; unschedule wire type PARTIAL (local descriptor only, no invented protocol type). |
| D-1481-C newsletter status sender | **PARTIAL** (local surface complete; status/revoke wire PARTIAL) | `src/services/newsletter-status.ts` | Status/revoke node builders + defensive ack parser; the reaction builder follows the one recorded in-tree pattern (`NewsletterService.reactToMessage`) exactly. Server wire shapes for status/revoke are not recorded. |
| D-1481-D modern constructors (10) | **DEFERRED** (all 10) | `src/services/modern-constructors.ts`, `test/phase2-constructors.test.mjs` (5/5) | Verified firsthand: recon-1481 records only constructor NAMES (and itself states per-function verification was not done); no field numbers/layouts/vectors exist anywhere in tree or catalog. Per constructor: descriptive caller-side input validated structurally, then structured rejection `content/modern-constructor-deferred`; registry `listDeferredModernConstructors()`; catalog fragment per constructor with the condition for lifting the deferral. Constructors: question, comment, poll-add-option, event-invite, scheduled-call, status-mention, question-answer, addYours, audience, metadata (audience/metadata recorded as ONE combined name — the split itself is unrecorded, noted in the fragment). |
| D-1481-E status/music stickers + host allowlist | **PARTIAL** | `src/services/status-stickers.ts`, `test/phase2-stickers.test.mjs` (25/25 with F/G) | Allowlist FIXED and fail-closed: parse URL first, match parsed hostname only (exact/subdomain), https only, credentials + metachar entries rejected (parse-first pattern like `parseMediaHost`). Six sticker constructors DEFERRED per name (no recorded fields/layouts) with input validation before the structured rejection. Default allowlist contents DEFERRED — recon records no host at all, so no host passes without a caller-supplied list. |
| D-1481-F voice wake-phrase | **SELESAI** (local surface) | `src/services/voice-wake.ts` | `matchVoiceWakePhrase` (two-sided normalization, word-boundary rule, remainder), per-instance bounded phrase store with dispose, `bindVoiceRecognition` over an injected recognition port (dispose → 0 subscriptions, proven). The recognition engine itself is DEFERRED (not recorded) — the injected port is the only path. |
| D-1481-G HTML-app validation + multiplayer prelude | **SELESAI** (validation) / **PARTIAL** (transport) | `src/services/html-app.ts` | `validateHtmlApp`: 1 MB ceiling (1,048,576 bytes) enforced structurally without truncation; 960 KB budget (983,040 bytes) as an explicit `withinBudget` flag (1024-based reading stated in the fragment). Multiplayer prelude is a local contract (roomId/seat/backoff schedule as local design, labeled as such). DEFERRED: visibility/storage guard semantics (names only recorded) — caller declarations shape-validated and named in `deferredGuards`; real wss transport (room/seat wire layout unrecorded). |
| D-1481-H history-sync proto fields | **DEFERRED** (entire wire shape) | `src/services/history-sync.ts` | Recon records only the type name + 10 field names — no field numbers, wire types, parent message, or enum semantics anywhere in tree/spec. Registry of recorded names + structured guard `content/history-sync-wire-shape-deferred`; lifting conditions written in the fragment. No encoder and no fabricated vector. |
| D-1481-I Native Flow review_and_pay builder | **SELESAI** | `src/services/native-flow.ts`, `test/phase2-nativeflow.test.mjs` (17/17 with 1483-B/J) | `buildReviewAndPayMessage` computes subtotal/total itself in BigInt (caller does not supply them), normalizes currency, and runs its output through the same relay validator (single generate↔relay path, invariant D). UI-only: no charging/settlement anywhere, stated in code + fragment. (Note: the brief's claim of a partial review_and_pay surface in message-builder.ts was checked — 0 hits; built fully in the new module, no duplication.) |
| D-1481-J link-preview videoEndCard + buildSocialPreview | **PARTIAL** | `src/services/link-preview.ts` | `buildSocialPreview` complete for the recorded facets over the catalog extended-text shape (golden vector byte-matched). `videoEndCard` DEFERRED: name recorded, field number/sub-shape recorded nowhere; its presence is validated, reported in `deferred[]`, never encoded (test proves output bytes identical with/without the facet). |
| D-1483-A validated pairing-code flow | **SELESAI** (with written PARTIAL notes) | `src/kernel/session/pairing-code.ts`, `src/kernel/session/creds.ts` (provisional fields), `src/client/client.ts` (wiring), `test/phase2-pairing-code.test.mjs` (25/25; legacy session/client sets 67/67 + 74/74, no HB-576/567/558 regression) | All recorded facts proven by tests: phone normalization 6–15 digits no leading 0; companion_hello nonce = exactly ONE NUL byte (hex `00`, not 0x30) captured on a fake port; ref TTL 180,000 ms + 30,000 ms grace (valid at 210,000, invalid at 210,001); snapshot rollback of provisional creds on cancel/expiry/dispose/no-ref/rate-limit (in-memory AND persisted deep-equal); code exposed only after the server ref arrives; 409 structured when registered/pending; custom code exactly 8 alphanumerics; handler: only `primary_hello` triggers, 3-attempt cap, in-flight dedup, background finish, `registered` untouched by the handler. PARTIAL notes: child layout under the stage nodes is a minimal v3 choice (the record fixes only node names/stages/the nonce byte); ref extraction accepts the recorded-plausible forms only; default timeout 120 s and the generate alphabet are v3 choices inside the recorded ranges. |
| D-1484-A pairing-code rate-limit handling | **SELESAI** | same module | `classifyNodeError`: code 429 or text `rate-overlimit` → structured 429 (`session/rate-limited`, `isRateLimited`, `retryable:false`, `retryAfterMs` from `retry_after_ms` verbatim or `retry_after` seconds ×1000); request path rolls back provisional creds, exactly 1 query sent (no auto-retry, counter-verified), error carries a retry hint. Naming decision: the recorded classifier name contains a third-party name, which this tree forbids in every file/identifier — the function is named `classifyNodeError` with identical semantics; mapping recorded here for the ledger. |
| D-1483-B native-flow relay validator + review_and_pay arithmetic | **SELESAI** | `src/services/native-flow.ts` | Every recorded rule implemented: unwrap of 5 wrapper kinds with circular guard (visited set + 16-layer bound), non-empty buttons, params JSON valid (default `'{}'`), messageVersion default 1, per-button name required + params JSON string/object + 64 KB UTF-8 guard + must encode an object; review_and_pay: sole button, 3-letter currency, reference_id required, type physical/digital-goods, non-empty items with safe-integer value/offset + uniform offset, subtotal == item sum, total == subtotal+tax+shipping−discount in BigInt, payment_settings identifier required and non-placeholder. v3 design choices (tax/shipping/discount field names inside `order`, placeholder set) written explicitly in the fragment as local design, not donor facts. |
| D-1487-A MessageBuilder v4.7 | **PARTIAL** (core FIXED) | `src/services/message-builder.ts`, `test/phase2-builder.test.mjs` (21/21 with B/C) | AIRich/Button/ButtonV2/Carousel builders compile ONLY to verified catalog shapes (fields 97/45/42) via the shared encoder; 5 golden vectors byte-for-byte; carousel media-header rule enforced at builder level. DEFERRED per facet (validated, reported in `deferred[]`, never encoded): URL/copy button params, card header media, ButtonV2 title/subtitle/thumbnail, AIRich title/footer + code/table/suggestions primitives, external toolkit preview (structured rejection), and an export named in the record with no described behavior (not created). |
| D-1487-B Ban Checker | **PARTIAL** (by design) | `src/services/ban-check.ts` | Number normalization + boundary validation FIXED; structured result `{number, banned, detail?, checkedAt, official:false}`; provider failures wrapped structurally. The real query is DEFERRED: no endpoint/request/response format is recorded anywhere, so queries run through a caller-injected provider port (the tree's own contract); without a provider → structured `service/ban-check-no-provider`. Inventing an endpoint was refused. |
| D-1487-C Rich Menu | **PARTIAL** (core FIXED) | `src/services/rich-menu.ts` | Recorded mapping built (header.title→headerTitle, body.title→bodyText, body.buttons→reply buttons with the button string as its own id — declared as a v3 design choice in the fragment, footer.text→footerText); spec API and fluent API byte-identical (golden-proven). DEFERRED per facet: header disclaimer, footer open-URL, optional header image, in-menu carousel cards (mentioned without recorded fields/shapes). |
| D-1487-D createReconnectManager | **SELESAI** (local) | `src/services/reconnect-manager.ts`, `test/phase2-runtime.test.mjs` (23/23 for D..K) | Manager over the client event surface using the tree's `backoffDelay` (1 s/2 s/4 s…, cap 30 s), maxAttempts, double-start rejection, dispose cancels a pending retry. DEFERRED facet: logged-out close detection is a caller predicate port (`isLoggedOutClose`) — no logout code/reason is recorded in the tree; without a predicate every unexpected close reconnects. |
| D-1487-E anti-delete | **SELESAI** (local) | `src/services/anti-delete.ts` | Retention over the pipeline's `onContent` hook (PollManager pattern): delete → handler receives the retained copy; unknown delete → `message: undefined`; bound 2,000 + 6 h TTL (recorded defaults); stop restores the hook and empties the store. |
| D-1487-F photo reactions | **PARTIAL** | `src/services/photo-reactions.ts` | FIXED: animated-webp detection vectors, upload-once-per-sticker with 6 h cache reuse, cycle count ≤30, emoji tap rules (removed/stale >60 s/cooldown/not-allowed). DEFERRED: photo/GIF/video→webp conversion (external converter not recorded → structured rejection without a convert port); the special sticker-reaction stanza (unrecorded → reaction sent as a normal tree sticker message via the send port). |
| D-1487-G quiz poll hidden voters | **PARTIAL** | `src/services/quiz-poll.ts` | Descriptor + golden pollCreation roundtrip FIXED; results expose hideVoter without voter identities; grading over PollManager. DEFERRED: correct-answer/hideVoter/canAddOption wire fields (no field numbers in tree) — descriptor-local metadata, never encoded; only the verified pollCreation shape reaches the wire. |
| D-1487-H newsletterVotePoll | **PARTIAL** (wire DEFERRED) | `src/services/newsletter-vote-poll.ts` | Full local validation (newsletter address/identity/options) + injected-port pattern (BanChecker precedent); without a port → `runtime/newsletter-vote-no-transport`; with a port → local receipt. The newsletter poll-vote wire shape is recorded nowhere (no query id/data path/stanza) → wire DEFERRED in full. |
| D-1487-I send queue | **SELESAI** (local) | `src/services/send-queue.ts` | Serial per-chat queue with global 1500 ms + per-chat 3000 ms pacing (test-proven start times [0, 3000, 4500]), rolling 20/min cap, one failing entry does not kill the queue, `idle()`, dispose rejects pending entries. |
| D-1487-J WA version memory | **SELESAI** (local) | `src/services/version-store.ts` | Lexicographic version compare; resolution never regresses to an older revision, persists newer versions, fetch failure falls back to memory; atomic file store (tmp+rename) proven across instances. |
| D-1487-K view-once download | **SELESAI** (local) | `src/services/view-once-download.ts` | Download via the `MediaService.downloadMedia` port → `{type, data, caption}`; quoted-message reply path; missing key → `runtime/view-once-key-missing`. |
| D-1487-L broadcastJidList relay | **SELESAI** (per-JID relay) | `src/services/relay-extras.ts`, `test/phase2-relay.test.mjs` (23/23 for L..Q + minors) | List 1..256 JIDs classified `broadcast`, order-preserving dedup, content built ONCE via `buildOutgoing` (invariant D parity), per-JID failures reported without stopping others; golden vector byte-identical to the catalog text vector. Facet: a single broadcast stanza is not recorded — relay runs per-JID over the normal send pipeline, stated in the fragment. |
| D-1487-M normalizeAudio loudness | **PARTIAL** (by design) | `relay-extras.ts` | Parameter contract enforced (targetLufs default −16, range −60..0; truePeak default −1 dBTP, −20..0; loudnessRange 1..50), non-empty audio required, processing via injected processor port with structurally validated output/failure; no port → `service/audio-normalize-no-processor`. The loudness engine/algorithm is recorded nowhere → DEFERRED. |
| D-1487-N keep/unkeep keep-in-chat | **PARTIAL** (by design) | `relay-extras.ts` | Message key fully validated at the boundary; operation via injected `KeepInChatPort`; no port → `service/keep-in-chat-no-port`. Wire DEFERRED: no keep field exists in the app-state sync-action table and no keep protocol type exists in the encoder — nothing to build on without inventing. |
| D-1487-O sendLocationButtonCard | **SELESAI** (composite) + 1 deferred facet | `relay-extras.ts` | Location message (field 5) followed by an interactive card (field 45, catalog cta pattern); two golden vectors from the tree encoder. Deferred facet, explicit in the result's `deferred[]`: a single-message location header on native flow is not recorded, so the composite is two sequential messages. |
| D-1487-P sendViewOnceText | **SELESAI** | `relay-extras.ts` | Text + catalog §4.5 view-once modifier (v2 default; v1/v2ext supported); golden vector byte-identical to the catalog vector; parse roundtrip verified. |
| D-1487-Q sticker reaction (minor) | **SELESAI** | `relay-extras.ts` | Catalog reaction shape (field 46) over a sticker message key; golden vector byte-identical to `reaction-basic`. |
| D-1487 minors: footerAudio, product-header | **DEFERRED** (full) | `relay-extras.ts` | Only a name + a "not rendered by clients" note (footerAudio) and a whole-message catalog product shape that is not a header (product-header) are recorded → both reject structurally (`content/footer-audio-unrecorded`, `content/product-header-unrecorded`); no field invented. |
| D-1488-A VoIP calling stack | **PARTIAL** | `src/services/voip.ts`, `test/phase2-voip.test.mjs` (22/22 for A/B/C) | FIXED from the two patterns actually recorded in-tree: inbound transition parsing + outbound reject stanza delegating to CallsService (golden vectors byte-identical), bounded local call registry (cap 1000, dispose → 0 listeners/empty), relay/feeder/media-engine PORT contracts with frame guards (empty/>1 MiB rejected before relay). DEFERRED, listed in `VOIP_DEFERRED_WIRE_SURFACES`: outbound offer/accept/terminate stanzas (methods throw `voip/deferred-wire-shape`; tests prove zero stanzas sent), relay wire protocol, frame format/codec, media engine implementation. Subpath `./voip` added to package.json exports by the coordinator. |
| D-1488-B voice recognition | **PARTIAL** (port surface only; wire DEFERRED in full) | `src/services/voice-recognition.ts` | Injected engine port with boundary validation (non-empty audio ≤16 MiB local cap, sampleRate 8,000–48,000, language tag) and output validation (text must be string, confidence sanitized 0..1); no engine → `engine-not-configured` (never pretends to recognize). Overlap with D-1481-F cannot be decided from recon-1487 and is stated as such. |
| D-1488-C username surface | **PARTIAL** | `src/services/username.ts` | USync username query follows the recorded contacts.ts pattern byte-for-byte (golden vector passes); the `<username/>` element is a pattern derivation, explicitly labeled NOT a verified wire capture in fragment + module header. Response parsing + 256-user batching FIXED (300 users → 2 queries 256+44; missing username child → `username: null`, never fabricated). Format validation is a LOCAL guard (≤64, `[A-Za-z0-9._-]`); exact server rules are DEFERRED and the guard does not claim them. set/claim username DEFERRED (`username/deferred-wire-shape`; zero stanzas sent, test-proven). |

## D-1456-A check (mandated re-check)

The run-1456 dissection notes (`farm-notes.md`, run-1456) describe the 11
rich primitives (citation/inline-entities, code, table, html, image, imgv2,
hscroll, sources, tip, suggestions, footer/footerAction) at name/description
level only — no sub-message field shapes. Per the mandate they therefore
**remain DEFERRED**; nothing was invented. (The Phase 2 builder worker
independently reached the same result for the overlapping code/table/
suggestions facets of D-1487-A.)

## Coordinator wiring performed after Phase 2

- `src/services/index.ts`: explicit export blocks for all 24 new service
  modules (name-collision check run first: zero duplicates among new
  modules and zero against the existing barrel).
- `src/store/index.ts`: `auth-state.js` exports. `src/kernel/session/index.ts`:
  `pairing-code.js` exports.
- `package.json`: `./voip` subpath added in the existing exports pattern
  (dist ESM/CJS + types verified present; CJS require smoke-tested).
- `NOTICE`: auth-state driver entry (host injects the driver; no new
  runtime dependency).
- `spec/content-catalog.md`: all 10 Phase 2 fragments merged under a
  Phase 2 section with begin/end markers (fragments retained in
  `spec/catalog-fragments/` as the pre-implementation record).
- Small cosmetic note left as-is: an unused `error` parameter marked
  `void error` in `reconnect-manager.ts` (maxAttempts path) — harmless,
  recorded here rather than silently edited post-gate.

## Design decisions (session-level, for the record)

1. HB-567: pre-attempt failures CONSUME the pairing budget (vs. stopping the
   loop by a separate mechanism) — keeps one accounting path.
2. HB-562 facet: lock fate tied to send settlement, not AbortSignal —
   preserves per-chat serialization exactly once.
3. HB-603: spec §7 jitter NOT implemented as random jitter (deterministic
   backoff kept); distribution budget untouched.
4. HB-604: `rich-tag-card` removed from the PN-only map and flagged for an
   owner decision (no catalog entry exists to correct it against).
5. HB-606: message-chat check deliberately not added (would break a legit
   pinned group-vote-via-1:1 case); pollKey-chat check only.
6. HB-338 facet: prototype redaction over console muting (least invasive,
   keeps engine diagnostics for non-secret lines).
7. HB-570 + O-1470-A: `resetPeer` is the single recovery primitive; the
   retry receipt fires only at the escalation-threshold crossing, 1:1
   only, after the reset, and is a resend request — never an ack.
8. Phase 2 honesty rule applied uniformly: recorded names without recorded
   shapes produce validated local surfaces + structured DEFERRED
   rejections/registries, never fabricated wire bytes. This is why
   D-1481-D and D-1481-H are DEFERRED in full despite being "assigned".
9. D-1484-A classifier renamed `classifyNodeError` (recorded name contains
   a forbidden third-party name; semantics identical).
10. Phase 2 barrel wiring uses explicit export lists in the tree's
    existing style; catalog fragments merged only after the combined gate
    was green.
