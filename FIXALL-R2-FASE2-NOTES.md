# FIX-ALL R2 — Fase 2 Re-Check Notes (READ-ONLY audit)

Auditor: Fase 2 re-check worker, 29 Nov 2026 (~20:42 WIB).
Scope: re-check every PARTIAL/DEFERRED facet left by
`FIXALL-POST301-REPORT.md` (Phase 2 table + D-1456-A check) against any
wire shape recorded SINCE that report. Honesty rule unchanged: a recorded
name without a recorded wire shape stays DEFERRED; wire bytes are never
invented. No `src/`/`spec/`/`test/` file was edited; no build/test run.

## Sources searched (every item below, unless noted)

1. `spec/content-catalog.md` (2,675 lines) + all 10 fragments in
   `spec/catalog-fragments/` (`p2-auth-proto`, `p2-builder`,
   `p2-constructors`, `p2-nativeflow`, `p2-pairing`, `p2-relay`,
   `p2-runtime`, `p2-scheduled`, `p2-stickers`, `p2-voip`).
2. `src/services/message-proto.ts` (2,918 lines, the tree's proto
   encoder) + the deferred registries in `src/services/`
   (`history-sync.ts`, `scheduled.ts`, `newsletter-status.ts`,
   `modern-constructors.ts`, `status-stickers.ts`, `html-app.ts`,
   `link-preview.ts`, `message-builder.ts`, `ban-check.ts`,
   `photo-reactions.ts`, `quiz-poll.ts`, `newsletter-vote-poll.ts`,
   `relay-extras.ts`, `voip.ts`, `voice-recognition.ts`, `username.ts`).
3. Ledger `~/workspace/aunubaileys-tools/heartbeat-ledger.md` run
   sections 1501–1516 (lines 24240–24655, extracted and grepped
   separately).
4. Parent recons `heartbeat-recon/recon-1501.md` … `recon-1516.md`
   (all read/grepped individually).
5. For D-1456-A: `heartbeat-recon/recon-1456.md` + the run-1456 farm
   notes at `heartbeat-tmp/run-1456-nov29/farm-notes.md` (the path
   `heartbeat-tmp/run-1456/` named in the brief does not exist; the
   run-1456 working dir is `run-1456-nov29/`).

**Timestamp proof that the in-tree record is unchanged since the prior
report:** `FIXALL-POST301-REPORT.md` mtime 2026-11-29 06:48 UTC;
`spec/content-catalog.md` 06:45 UTC, all catalog fragments 06:31–06:40
UTC, `src/services/message-proto.ts` 06:15 UTC,
`src/services/history-sync.ts` 06:33 UTC — every spec/proto source
predates the report. The only post-report sources are recons/ledger
runs 1501–1516 (17:00–20:28 WIB). All verdicts below rest on that.

**Headline result: 20 of 21 items STILL DEFERRED in full. One item
(D-1481-H, item 6) is NEWLY RECORDED at name level only — field names +
an enum name, with NO field numbers and NO enum value anywhere in the
tree — so its wire shape remains DEFERRED for implementation. Item 21
is an identification question, answered below; its status is unchanged.**

---

## 1. D-1481-B scheduled messages — server send stanza; unschedule wire type

**Verdict: STILL DEFERRED.**

Evidence:
- `spec/catalog-fragments/p2-scheduled.md` (pre-report record, unchanged):
  "Bentuk wire persis stanza terjadwal … **tidak tercatat** — tidak ada
  nomor field, nama atribut, atau tata letak node yang terverifikasi";
  unschedule entry: "Tidak ada nomor type protokol yang dikarang untuk
  pembatalan: type protokol pohon yang tercatat (0/3/11/14/27) tidak
  memuat pembatalan jadwal"; send path "DEFERRED (bentuk tak tercatat)".
- Post-report sweep: `grep -i "scheduled|unschedule"` over
  recon-1501…1516 → **0 hits**. Ledger runs 1501–1516: `scheduled
  message` 0 hits.
- Near-miss checked and rejected: recon-1501 / ledger run-1501 record
  that the D-1501-A donor's README *claims* `cta_reminder` /
  `cta_cancel_reminder`, but the parent verified **0 hits in the donor
  lib code** ("Klaim README tak terbukti di lib") — an unverified README
  claim is not a recorded wire shape and does not unblock this item.

## 2. D-1481-C newsletter status sender — status/revoke server wire shapes

**Verdict: STILL DEFERRED.**

Evidence:
- `p2-scheduled.md` Bagian C: status node is a module-local node
  ("Bentuk stanza status server tidak tercatat … wire = DEFERRED");
  revoke node likewise ("Bentuk stanza cabut server TIDAK tercatat =
  PARTIAL"); the only recorded stanza pattern remains the reaction node
  copied from `NewsletterService.reactToMessage`.
- Post-report sweep: `grep -i "newsletter.*status|status.*newsletter"`
  over recon-1501…1516 → **0 hits**. Ledger run-1504 mentions
  "newsletter/status helpers" only as a *parity name list* for the
  VORTEX donor (see item 9 note) — no stanza layout, no attributes.

## 3. D-1481-D the 10 modern constructors

**Verdict: STILL DEFERRED (all 10: question, comment, poll-add-option,
event-invite, scheduled-call, status-mention, question-answer, addYours,
audience, metadata).**

Evidence:
- `spec/catalog-fragments/p2-constructors.md`: per-constructor entry
  "Bentuk proto | TIDAK TERCATAT di recon-1481" for every one of the 10;
  the fragment's lifting condition requires, per constructor, a recorded
  carrier field number + sub-message layout + generate/relay rules —
  none has appeared.
- Post-report sweep: greps for
  `question|comment|poll-add|event-invite|scheduled-call|status-mention|question-answer|addYours|audience`
  over recon-1501…1516 → only unrelated trap-note hits (DONATE_URL
  comment markers in recon-1512/1513); no constructor name, no field
  layout. Ledger runs 1501–1516: no D-1481-D shape entry.
- `src/services/message-proto.ts`: no new content kinds for any of the
  10 (file predates the report; see timestamp proof).

## 4. D-1481-E the 6 status/music sticker constructors + default allowlist contents

**Verdict: STILL DEFERRED (constructors and default allowlist).**

Evidence:
- `spec/catalog-fragments/p2-stickers.md` D-1481-E: the six constructors
  are music-message (`buildMusicMessage`) + music sticker, channel
  sticker, link sticker, location sticker, message sticker — each
  "Bentuk proto | TIDAK TERCATAT di recon-1481", "Status vektor | Belum
  ada — DEFERRED". Allowlist entry: "**Isi allowlist bawaan TIDAK
  tercatat di recon-1481**" — no host is recorded anywhere, so the
  default list remains empty/fail-closed exactly as shipped.
- Post-report sweep: `grep -i "sticker"` over recon-1501…1516 → only
  farm bookkeeping (`brat-sticker` bumps, a struck sound-sticker bot)
  and the D-1506-A spoiler note; `grep -i "allowlist"` → one hit, an
  unrelated creds-load allowlist in recon-1514 (HB-635). No music host
  name appears in any post-report source.

## 5. D-1481-G HTML-app — visibility/storage guard semantics; multiplayer wss transport

**Verdict: STILL DEFERRED (both facets).**

Evidence:
- `p2-stickers.md` D-1481-G: recon-1481 records only the *mention*
  "visibility/storage guards" ("tanpa rincian aturan") and a multiplayer
  prelude (`html-multiplayer.js`, room/seat over wss, reconnect backoff
  "tanpa angka backoff"). Prelude entry: "Bentuk proto | TIDAK TERCATAT
  di recon-1481: tidak ada layout node/pesan wss, tidak ada format
  room/seat di wire".
- Post-report sweep: `grep -i "html-app|htmlApp|multiplayer"` over
  recon-1501…1516 → **0 hits**; ledger runs 1501–1516 likewise none.
  Nothing records guard semantics (names/thresholds) or a room/seat wire
  layout.

## 6. D-1481-H history-sync — SPECIAL (PyLeys on-demand shape)

**Verdict: NEWLY RECORDED at NAME level only (field names + enum name,
from a farm source outside the tree). Field NUMBERS and the enum VALUE
are NOT recorded anywhere in the tree — the wire shape therefore remains
DEFERRED for implementation until numbers enter the catalog.**

### What is newly recorded, and where (exact citations)

- `heartbeat-recon/recon-1515.md`, farm section (parent-verified
  firsthand via GitHub Contents API):
  "`request_chat_history` (`src/pyleys/client.py:4793–4850`) mencatat
  wire shape on-demand history-sync —
  `PeerDataOperationRequestType.HISTORY_SYNC_ON_DEMAND` +
  `historySyncOnDemandRequest{chatJid, onDemandMsgCount, accountLid,
  oldestMsgId, oldestMsgTimestampMs, oldestMsgFromMe}`. Katalog v3
  Bagian H (D-1481-H) masih **DEFERRED (bentuk wire tak tercatat)** —
  PyLeys sumber farmed pertama yang mencatat bentuk itu. D-1481-H tetap
  DEFERRED sampai bentuk wire masuk katalog."
- Ledger run-1515 section carries the identical record (1 hit each for
  `PeerDataOperation` and `HISTORY_SYNC_ON_DEMAND` in ledger lines
  24240–24655 — the only such hits in runs 1501–1516).
- `recon-1516.md` confirms the standing state: "D-1481-H tetap DEFERRED
  (PyLeys satu-satunya sumber farmed)" — PyLeys is the *only* farm
  source; no second source corroborates numbers.

So the newly recorded shape is exactly:
- Parent/enum type name: `PeerDataOperationRequestType`
- Enum member NAME: `HISTORY_SYNC_ON_DEMAND` (no numeric value recorded)
- Request field NAME: `historySyncOnDemandRequest`, with field names
  `chatJid`, `onDemandMsgCount`, `accountLid`, `oldestMsgId`,
  `oldestMsgTimestampMs`, `oldestMsgFromMe` (no field numbers, no wire
  types recorded in the recon/ledger record).

### What the v3 tree itself contains (verified firsthand)

- `grep -rn "PeerData" src/ spec/ test/` → **0 hits**. There is NO
  `PeerDataOperationRequestMessage` (or any PeerData message) anywhere
  in the tree.
- `grep -rn "OnDemand|ON_DEMAND|onDemand" src/ spec/` → **0 hits**.
  `grep -rn "oldestMsg|accountLid" src/ spec/` → **0 hits**.
- `grep -n "historySync|HistorySync|PeerData"
  src/services/message-proto.ts` → **0 hits** (rc 1). The tree's proto
  encoder contains no history-sync message at all.
- `find . -name "*.proto"` (excluding node_modules) → **no .proto files
  exist in the tree**; the encoder is hand-written tables in
  `message-proto.ts`, so there is no proto definition file that could
  carry the numbers.
- `spec/content-catalog.md`: **no PeerDataOperation section exists**;
  `grep -i "peerdata|peer data"` over the catalog + all fragments →
  0 hits. The catalog's only history-sync entry is Bagian H
  (D-1481-H, lines ~1206–1231), which records the *other* name set (see
  registry below) and states DEFERRED. There is **no field-number table
  for PeerDataOperation / historySyncOnDemandRequest anywhere in the
  catalog** — the numbers are NOT derivable from the tree's own proto
  catalog.
- Current deferred registry, `src/services/history-sync.ts` (47 lines,
  read in full): records exactly ONE message type name,
  `RecoverableHistoryConversation`, and TEN field names —
  `historyChatId`, `groupHistoryToggleMode`,
  `omittedConversationsProvided`, `supportOmittedConversationIndex`,
  `knownEpoch`, `mutationNames`, `refreshSupported`,
  `isCtwaMessageReceived`, `webviewInteraction`, `transcript` — plus
  the guard `assertHistorySyncWireShapeKnown()` throwing
  `content/history-sync-wire-shape-deferred`. **None of the six PyLeys
  field names and neither PyLeys type name appears in this registry**
  (the registry predates recon-1515 and has not been updated).

### Bottom line for the implementer

Field NAMES: recorded (PyLeys, recon-1515 + ledger run-1515).
Enum member NAME: recorded (`HISTORY_SYNC_ON_DEMAND`).
Field NUMBERS for `chatJid` / `onDemandMsgCount` / `accountLid` /
`oldestMsgId` / `oldestMsgTimestampMs` / `oldestMsgFromMe`: **not
present in the tree, not present in `spec/content-catalog.md`, not in
any fragment, not in `message-proto.ts`** — and the recon/ledger record
itself does not state them. Enum numeric VALUE for
`HISTORY_SYNC_ON_DEMAND`: likewise not recorded in any searched source.
Parent message field number for `historySyncOnDemandRequest` inside a
PeerDataOperationRequestMessage: not recorded. Lifting this deferral
still requires a protocol record carrying parent message + field
numbers + wire types (+ enum value/semantics) — exactly the lifting
condition written in `spec/catalog-fragments/p2-auth-proto.md` Bagian H.
Do NOT derive numbers from the farm source's code by porting; per the
recon itself: "D-1481-H tetap DEFERRED sampai bentuk wire masuk
katalog."

## 7. D-1481-J link-preview `videoEndCard`

**Verdict: STILL DEFERRED.**

Evidence:
- `spec/content-catalog.md` Entri B (D-1481-J), line ~1921: "Bentuk wire
  field `videoEndCard` pada bentuk pratinjau TIDAK tercatat di mana pun
  di pohon/spec — nomor field dan sub-bentuknya tidak dikarang"; the
  facet is validated, reported in `deferred[]`, never encoded.
- Post-report sweep: `grep -i "videoEndCard"` over recon-1501…1516 →
  **0 hits**; ledger runs 1501–1516 → **0 hits**.

## 8. D-1487-A MessageBuilder deferred facets

Facets: URL/copy button params, card header media, ButtonV2
title/subtitle/thumbnail, AIRich title/footer + code/table/suggestions
primitives, external toolkit preview.

**Verdict: STILL DEFERRED (every facet).**

Evidence:
- `spec/catalog-fragments/p2-builder.md` line 29 (deferred-facet list):
  Button `addUrl`/`addCopy` paramsJson "tidak tercatat di katalog";
  Button `setImage` + carousel card header media — "bentuk interaktif v3
  tidak membawa field header media"; ButtonV2
  `setTitle/setSubtitle/setThumbnail` — legacy button shape carries only
  contentText/footerText/buttons; AIRich `setTitle/setFooter` + the
  code/table/suggestions primitives and the external toolkit preview
  are listed as recorded-name/no-recorded-wire-shape.
- Post-report sweep: no MessageBuilder facet shape in recon-1501…1516
  or ledger runs 1501–1516. The only post-report MessageBuilder mention
  is recon-1503 (Alexionvonss dissection): "0 delta (MessageBuilder =
  D-1487-A …)" — i.e. the donor's builder was *parity* with the already
  allocated D-1487-A surface; no new params/layout recorded.

## 9. D-1487-B Ban Checker — endpoint/request/response format

**Verdict: STILL DEFERRED.**

Evidence:
- `p2-builder.md` Entri B: "Endpoint, format permintaan, dan format
  respons API eksternal itu TIDAK tercatat di mana pun di pohon/spec";
  status PARTIAL by design behind the injected `BanCheckProvider` port.
- Post-report near-miss checked and rejected: ledger run-1504
  (D-1504-A) lists "checkStatus/ban-check" among the VORTEX donor's
  *parity* surfaces ("Sisanya paritas (… checkStatus/ban-check,
  makeInMemoryStore, newsletter/status helpers)") — a name in a parity
  list, with no endpoint, request, or response format recorded.
  `grep -c "Ban Checker"` in ledger runs 1501–1516 = 0; recon-1501…1516
  contain no ban-check format.

## 10. D-1487-F photo reactions — media→webp conversion + sticker-reaction stanza

**Verdict: STILL DEFERRED (both facets).**

Evidence:
- `spec/catalog-fragments/p2-runtime.md` line 66: "bentuk stanza
  'reaksi stiker' khusus TIDAK tercatat = DEFERRED"; line 67: conversion
  of photo/GIF/video to webp "memerlukan konverter eksternal yang tidak
  tercatat di pohon" — without an injected `convertToSticker` port the
  input is rejected. (The fragment's recorded webp facts are only the
  local animated-webp detection vectors.)
- Post-report sweep: `grep -i "webp"` over recon-1501…1516 → 0 hits for
  any converter or stanza shape. Related-but-not-unblocking: ledger
  run-1506 notes a donor's *local* `audioSticker` conversion (jpg/png→
  webp 512 via sharp/@napi-rs/image; mp3/m4a/wav→ogg/opus via ffmpeg)
  and adjudicates it "varian mekanisme kelas audio-sticker yang
  tercatat (D-1081-A)" / "Bukan delta" — that is the audio-sticker class
  mechanism, not a photo-reaction converter record and not a
  sticker-reaction stanza; it records no stanza shape for D-1487-F.

## 11. D-1487-G quiz poll — correct-answer / hideVoter / canAddOption wire field numbers

**Verdict: STILL DEFERRED.**

Evidence:
- `p2-runtime.md` D-1487-G entry: "Field wire untuk jawaban benar /
  sembunyi-pemilih / tambah-opsi TIDAK tercatat (tidak ada nomor field
  di pohon) = DEFERRED: ketiga fakta itu hidup sebagai metadata
  deskriptor lokal modul, tidak pernah di-encode ke wire." Only the
  tree-verified `pollCreation` shape (name + options +
  selectableCount) reaches the wire; the golden vector's own notes
  state the correct answer is NOT in the bytes.
- Post-report sweep: `grep -i "quiz"` over recon-1501…1516 → **0 hits**;
  ledger runs 1501–1516 → **0 hits**. `message-proto.ts` pollCreation
  encoding (lines ~1124–1173) unchanged since before the report and
  contains no correct-answer/hideVoter/canAddOption field.

## 12. D-1487-H newsletterVotePoll wire shape

**Verdict: STILL DEFERRED.**

Evidence:
- `p2-runtime.md` D-1487-H entry: "TIDAK tercatat sama sekali: tidak ada
  query id Mex, data path, atau bentuk stanza vote poll newsletter di
  pohon."
- Post-report sweep: `grep -i "newsletterVotePoll|newsletter.*vote"`
  over recon-1501…1516 → **0 hits**; ledger runs 1501–1516:
  `newsletterVote` 0 hits. (D-1504-A's `newsletterJidFromInvite` — item
  in the final sweep — is an invite→JID resolver via WMex
  `xwa2_newsletter_metadata` key type INVITE; it records no poll-vote
  query id or stanza and does not unblock this item.)

## 13. D-1487-M normalizeAudio loudness engine/algorithm

**Verdict: STILL DEFERRED.**

Evidence:
- `spec/catalog-fragments/p2-relay.md` Entri M: "Mesin pemroses
  (algoritma pengukuran/gain, perkakas eksternal) TIDAK tercatat di
  mana pun di pohon/spec"; only the local parameter contract
  (targetLufs −16 default, −60..0; truePeak −1 dBTP, −20..0;
  loudnessRange 1..50) is recorded, enforced via the injected processor
  port.
- Post-report sweep: `grep -i "normalizeAudio|loudness|LUFS"` over
  recon-1501…1516 → **0 hits**; ledger runs 1501–1516: `normalizeAudio`
  0 hits. No engine, algorithm, or external tool name has been recorded.

## 14. D-1487-N keep/unkeep keep-in-chat wire

**Verdict: STILL DEFERRED.**

Evidence (re-verified firsthand this audit, not just from the fragment):
- `p2-relay.md` Entri N + `spec/content-catalog.md` line ~2159: "tidak
  ada field aksi app-state untuk keep pada tabel `SYNC_ACTION_FIELD`,
  tidak ada tipe pesan protokol keep pada encoder, dan tidak ada tata
  letak stanza keep yang terverifikasi."
- This audit re-ran the check: `grep -i "keep" src/services/appstate.ts`
  → no keep sync-action field; the catalog statement stands.
- Post-report sweep: `grep -i "keep-in-chat|keepInChat|unkeep"` over
  recon-1501…1516 → **0 hits**; ledger runs 1501–1516: `keep-in-chat`
  0 hits.

## 15. D-1487-O single-message location header on native flow

**Verdict: STILL DEFERRED** (the shipped two-message composite stands).

Evidence:
- `p2-relay.md` Entri O: `buildLocationButtonCard` produces the
  existing `location` key (field 5) followed by an `interactive` card
  (field 45); vector notes state the compilation happens "tanpa field
  header lokasi karangan" — no location-header field on the native-flow
  shape is recorded.
- Post-report sweep: `grep -i "location header"` in ledger runs
  1501–1516 → 0 hits; no recon records a single-message location-header
  layout.

## 16. D-1487 minors — footerAudio, product-header

**Verdict: STILL DEFERRED (both, in full).**

Evidence:
- `p2-relay.md` minors: footerAudio — "Yang tercatat hanya nama +
  catatan … tidak dirender klien"; no footer-audio field on the audio
  shape (field 8) or any other catalog shape; `buildFooterAudio`
  rejects `content/footer-audio-unrecorded`. product-header — only a
  name + "butuh katalog bisnis asli" note; the catalog Product shape
  (field 30) is a whole product message, NOT a header; no product-header
  field on the interactive shape; rejects
  `content/product-header-unrecorded`.
- Post-report sweep: `grep -i "footerAudio|product-header"` over
  recon-1501…1516 → **0 hits**; ledger runs 1501–1516: `footerAudio`
  0 hits.

## 17. D-1488-A VoIP — outbound offer/accept/terminate stanzas, relay wire protocol, frame format/codec

**Verdict: STILL DEFERRED (all three wire surfaces).**

Evidence:
- `spec/catalog-fragments/p2-voip.md` "Permukaan VoIP DEFERRED" entry:
  "TIDAK ADA — tidak tercatat: (1) konstruksi stanza offer/accept/
  terminate keluar; (2) protokol wire relay transport (alamat,
  handshake, format paket); (3) format frame audio/video dan negosiasi
  codec; (4) implementasi mesin media". The only recorded outbound
  stanza remains reject (delegating to CallsService); inbound
  `<offer …>` *parsing* is recorded (vector `call-offer-parse`) — that
  is receive-side parsing, not an outbound offer construction.
- Post-report sweep: VoIP mentions in recon-1501…1516 are farm
  bookkeeping only — recon-1502 (`@eduh_dev021/wappmeow-voip-media`
  rebrand, "0 delta (VoIP dalam D-1488-A)"; crysnovax voip quartet
  ABAIKAN as stubs) and recon-1505 (confirming the run-1502 ABAIKAN
  disposition). No stanza layout, relay protocol, frame format, or
  codec fact recorded. Ledger runs 1501–1516 VoIP hits (14) are the
  same farm entries.

## 18. D-1488-B voice recognition engine

**Verdict: STILL DEFERRED.**

Evidence:
- `p2-voip.md` D-1488-B: recon records "hanya NAMA 'voice-recognition'.
  Tidak ada bentuk wire" — the tree ships only the injected
  `SpeechRecognitionEnginePort` surface; "wire/protokol voice
  recognition = DEFERRED total"; no engine is recorded.
- Post-report sweep: `grep -i "voice recognition|speech"` over
  recon-1501…1516 → **0 hits**; no engine name/algorithm/API recorded in
  ledger runs 1501–1516.

## 19. D-1488-C set/claim username wire shape

**Verdict: STILL DEFERRED.**

Evidence:
- `p2-voip.md` D-1488-C: the USync username *query* follows the recorded
  contacts pattern (the `<username/>` element is explicitly a pattern
  derivation, NOT a verified wire capture); "Menetapkan/mengklaim
  username (set/claim) = DEFERRED — tidak [tercatat]"; exact server
  format rules also DEFERRED (the ≤64 / `[A-Za-z0-9._-]` guard is a
  local guard only).
- Post-report sweep: `grep -i "username"` over recon-1501…1516 → 0 hits
  recording a set/claim shape; the single ledger hit is a run-1502
  bughunt reading list mentioning `username.ts` as a file read, not a
  wire record.

## 20. D-1456-A the 11 rich primitives

Primitives: citation/inline-entities, code, table, html, image, imgv2,
hscroll, sources, tip, suggestions, footer/footerAction.

**Verdict: STILL DEFERRED (all 11) — no sub-message field shapes
recorded beyond names/descriptions, in the original record or since.**

Evidence:
- Original record re-read firsthand:
  `heartbeat-tmp/run-1456-nov29/farm-notes.md` lines 59–71 (D-1456-A):
  the donor's `lib/Utils/messages.js:1137` compiles a `richMessage`
  object "(text + sitasi/inline-entities hyperlink/citation/latex,
  code, table, html `GenAIaeacdsnwHtmlPrimitive`, image(s), imgv2,
  hscroll/reels, sources, tip, suggestions, footer, footerActionV2)"
  into `richResponseMessage` field 97 "(submessages + sections
  `unifiedResponse` base64)" + `editrich` via protocolMessage
  (`messages.js:1911` pendingRichEdit). This is a name/description-level
  dissection: it names the target (field 97, already in the v3 catalog
  as `aiRichResponse`), one donor-internal class name for the html
  primitive, and the `unifiedResponse` section mechanism — but records
  **no field number, wire type, or sub-message layout for any of the 11
  primitives**. `heartbeat-recon/recon-1456.md` carries the same
  summary and notes D-1456-A exists only in the run-1456 ledger section
  (L23434).
- Tree state: `src/services/message-proto.ts` `aiRichResponse` encoding
  (lines ~1495–1530) supports only text sub-messages (field 3 strings,
  `MAX_RICH_SUBMESSAGES` cap) — no code/table/html/image/imgv2/hscroll/
  sources/tip/suggestions/footer sub-message shapes exist in the
  encoder or the catalog.
- Post-report sweep: `grep -i "richMessage|editrich|citation"` over
  recon-1501…1516 → **0 hits**. Nothing since the prior report adds a
  sub-message shape; the prior report's D-1456-A adjudication stands
  verbatim.

## 21. D-1481-A — the one further recorded factory outside the six assigned backends

**Identification: `useNekoDBAuth`** — the embedded-database auth-state
backend ("NekoDB").

Evidence:
- The auth fragment itself deliberately does NOT write the name
  (clean-room rule): `spec/catalog-fragments/p2-auth-proto.md`,
  "Catatan cakupan": "satu factory terekam lain pada D-1481-A (backend
  basis-data tertanam bernama khusus pada catatan recon) TIDAK termasuk
  enam backend yang ditugaskan pada fase ini → DEFERRED … namanya tidak
  ditulis di pohon sesuai aturan kebersihan clean-room."
- The name is in the source recon: `heartbeat-recon/recon-1481.md`
  line 21 lists the D-1481-A factories as "`use-mongo-auth-state`,
  `use-mysql-auth-state`, `use-postgres-auth-state`,
  `use-redis-auth-state`, `use-sqlite-auth-state`,
  `use-single-file-auth-state`, **`useNekoDBAuth`**, `auth-store`
  (`makeAuthStateFromStore`)". The six assigned backends are
  single-file/sqlite/mysql/postgres/mongo/redis, plus the generic
  `auth-store` adapter — leaving `useNekoDBAuth` as the one further
  recorded factory.
- **Has anything changed? No.** `grep -i "NekoDB"` over
  recon-1501…1516, ledger runs 1501–1516, and the whole v3 tree
  (`src/` + `spec/`) → **0 hits** in all post-report sources (the name
  occurs only in pre-report ledger history, 12 hits total in the full
  ledger, all from the run-1481 era). No backend, no driver contract,
  no shape for it has been recorded or implemented since; it remains
  DEFERRED and unnamed inside the tree, exactly as the prior report
  left it.

---

## Final sweep — any OTHER newly recorded wire shape in recon/ledger 1501–1516?

All farm deltas recorded in runs 1501–1516 were enumerated and checked
against the Fase 2 facets above:

| Delta | Recorded shape (summary) | Unblocks a Fase 2 facet above? |
|---|---|---|
| D-1501-A `sendForwardChannel` (recon-1501, ledger run-1501) | `forwardedNewsletterMessageInfo` attached to ContextInfo (`newsletterJid`, `newsletterName`, `serverMessageId` default 1, `contentType`, `accessibilityText`, `forwardingScore` default 1) via `buildMergedContextInfo`, delegating to sendInteractive/sendCarousel/plain media | **No** — no Fase 2 facet concerns forwarded-newsletter contextInfo. (Its donor README's unverified `cta_reminder`/`cta_cancel_reminder` claims were checked against item 1/3 and rejected — 0 hits in donor lib.) |
| D-1504-A `newsletterJidFromInvite` (recon-1504) | Resolve `whatsapp.com/channel/...` → newsletter JID via WMex `xwa2_newsletter_metadata` (key type INVITE) | **No** — does not record a status/revoke stanza (item 2), a poll-vote query/stanza (item 12), or a ban-check format; its "checkStatus/ban-check, newsletter/status helpers" parity list is names only (item 9). |
| D-1505-A view-once receive event (recon-1505) | Receive-time `view-once.unavailable` event (key/timestamp/pushName) on `view_once_unavailable_fanout` notice + opt-in `viewOnceResend` resend request | **No** — D-1487-K (view-once download) was SELESAI (local) in the prior batch, not a deferred facet; no listed facet concerns a receive-time view-once event. |
| D-1506-A `contextInfo.isSpoiler` (recon-1506) | Media messages set flag `contextInfo.isSpoiler` instead of the `spoilerMessage` wrapper (field 118); non-media text keeps the wrapper | **No** — spoiler is not among the Fase 2 facets above. |
| D-1506-B instant* media types (recon-1506) | `getMediaType` send-path classification: `instantImageMessage` → image; `instantVideoMessage` → gif if `gifPlayback`, else video (types already decode-only at fields 135/136) | **No** — no Fase 2 facet concerns instant* classification. |
| PyLeys history-sync (recon-1515) | See item 6 | **Partially, names only** — the sole cross-effect found; numbers still missing, wire stays DEFERRED. |

All other runs in the window record **no farm delta at all**:
recon-1502 (0 delta), recon-1503 (0 delta; Alexionvonss = parity +
trap), recon-1507…1514 and recon-1516 (farm FLAT / bumps with "0 delta"
dissections / trap adjudications only). Their bughunt numbers
(HB-618…HB-637) are v3 bug findings, not wire-shape records for Fase 2
facets. A field-number sweep over all 16 recons finds only two field
mentions — field 118 and fields 135/136, both belonging to
D-1506-A/B above.

**Sweep conclusion: apart from the D-1481-H name-level record (item 6),
no newly recorded wire shape in recon-1501…1516 or ledger runs
1501–1516 maps to — or unblocks — any Fase 2 deferred facet.**

## Tally

- Items re-checked: 21 (items 1–21).
- **STILL DEFERRED in full: 19** (items 1, 2, 3, 4, 5, 7, 8, 9, 10, 11,
  12, 13, 14, 15, 16, 17, 18, 19, 20).
- **NEWLY RECORDED, names only — wire still DEFERRED for numbers: 1**
  (item 6, D-1481-H).
- **Identification answered, status unchanged (DEFERRED): 1**
  (item 21, D-1481-A / `useNekoDBAuth`).
- NEWLY RECORDED with a complete wire shape (field numbers + layout)
  sufficient to lift a deferral: **0**.
