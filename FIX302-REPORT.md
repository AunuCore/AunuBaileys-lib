# Laporan Operasi 3.0.2 — AunuBaileys v3 (`aunucore-v3`)

Perintah Aunu (29 Nov 2026, 23:03 WIB): "Fix langsung ke 3.0.2 Dan deep
scan untuk critical bug", diperluas 23:13 WIB ("implementasikan semua
yang belum di implementasi seperti yang tertulis di dokumen") dan 23:16
WIB (keputusan HB-604 hasil riset parent). Laporan ini mencakup FASE A
(deep scan), FASE B (fix batch), dan FASE C (implementasi dokumen).

**Gerbang akhir (dijalankan sekali, serial, sesudah semua fase,
lalu diulang sesudah HB-638 masuk):**
`npm run build` 0 error; `npm test` penuh **1050/1050 lulus, 0 gagal**;
cek tipe (`test:types`) bersih. Baseline sebelum operasi: **992/992**.
Selisih +58 tes semuanya tes baru operasi ini (dirinci per item di
bawah). Tidak ada publish npm, tidak ada push git, pohon 2.x tidak
disentuh (hanya dibaca sebagai referensi fakta protokol HB-604).

---

## FASE B — item pasti

### 1. HB-625 ADDENDUM 1 — FIXED
`src/signal/memory-store.ts`: `reqBytes` kini diterapkan pada
`saveIdentity` dan `savePeerIdentity`; helper `reqRegistrationId`
memvalidasi id registrasi; `saveSession` menolak `serialized`
non-string dengan `signal/invalid-record` (ditolak, bukan di-decode).
Regresi: `test/fix302-store.test.mjs` (6 tes) — keempat bentuk cacat →
`invalid-record`; identitas valid bertahan sesudah save string yang
ditolak.

### 2. HB-609 ADDENDUM 1 — FIXED
`src/services/messages.ts`: `recoverPeerSession` ditulis ulang —
bundle pemulihan dibangun DULU; bila pembangunan bundle gagal,
pemulihan dibatalkan dengan event `messages.session-reset-failed`
(kode `messages/recovery-bundle-unavailable`) TANPA mereset sesi peer
dan TANPA receipt kosong, sehingga sesi yang masih ada tidak
dihancurkan. `noteDecryptFailure` kini re-arm pada setiap kelipatan
ambang (`failures % DECRYPT_FAILURE_ESCALATION_THRESHOLD === 0`),
jadi kegagalan berikutnya dapat mencoba lagi — tidak ada wedge
permanen. Jalur normal HB-609 tidak berubah. Spec
`spec/send-receive-pipeline.md` diperbarui mengikuti perilaku baru.
Regresi: `test/fix302-messages.test.mjs` (fault injection bundle gagal
→ sesi tidak ter-reset destruktif; re-send peer sesudahnya pulih).

**Perubahan tes legacy (dengan alasan):** `StubSignal` di
`test/fixpost-o1470a.test.mjs` dan `test/fixall301-messages.test.mjs`
ditambah metode `ownPreKeyBundle`/`identityKeyPair`/`registrationId`
(bundle well-formed: signedPreKey keyId 1, preKey keyId 2, signature
64 B, registrationId 4242). Alasan: stub tersebut mendahului permukaan
bundle HB-609 dan bergantung pada urutan reset-first yang memang
diubah oleh addendum ini; tanpa metode bundle, stub tidak dapat
menjalani jalur pemulihan baru sama sekali. Gabungan file terdampak
67/67 lulus sesudah perubahan.

### 3. OBSERVASI K5 run-1520 — PROBE TERBUKTI, FIXED
Probe (`/tmp/scan-k5/probe.mjs`) membuktikan: kunci per-chat terkunci
permanen bila tracked send tidak pernah settle. Fix di
`src/services/messages.ts`: batas abandon `LOCK_ABANDON_MULTIPLE = 10`
(`lockAbandonMs = min(lockTimeoutMs × 10, MAX_TIMER_MS)`); kunci yang
ditinggalkan dilepas dengan event teramati `messages.lock-abandoned
{chatId, heldMs}`. Semantik HB-562 untuk pemanggil TIDAK berubah
(race pemanggil tetap reject seperti sebelumnya). Spec
`spec/send-receive-pipeline.md` Bagian 6 ditambah kalimat batas
abandon. Verifikasi: batch messages 27/27 + probe pasca-fix lulus.

### 4. HB-638 (LOW, dinomori parent) — FIXED
**Dedup (diperiksa dulu):** bukan duplikat temuan FASE A — SCAN-G1
(mediaKey) dan SCAN-X2 (interpolasi hostname) adalah situs/faset
berbeda di file yang sama; bukan duplikat addendum HB-530 run-1440
(itu faset TIMEOUT pada panggilan yang sama; ini faset SIZE — root
dan fix berbeda). Parent re-run probe
`heartbeat-tmp/run-1524/bughunt/t1524-media-upload-resp.mjs` rc 0,
identik dengan laporan: JSON 2 MiB dengan `maxDownloadBytes: 1024`
diterima penuh (heap +2007 KiB, `directPath` kembali), sementara blob
unduh 2 MiB yang sama ditolak `service/media-too-large`.
`uploadMedia` mem-parse body respons unggah via `response.json()`
tanpa cap ukuran (`src/services/media.ts:659`), sementara sisi unduh
di file yang sama menegakkan `readBoundedBody` (cap default 256 MiB).
Ancaman: host unggah kompromis / `customUploadHosts` jahat.
Fix: body respons unggah kini dibaca lewat `readBoundedBody` dengan
cap `MAX_UPLOAD_RESPONSE_BYTES` = 1 MiB lalu `JSON.parse`
(`JSON.parse(new TextDecoder().decode(bytes))`, pola yang sama seperti
`engine-provider.ts:1229`); `readBoundedBody` digeneralisasi dengan
parameter `limit` + `label` (default-nya mereproduksi pesan unduhan
persis: `media download exceeded the limit of …`). Oversize
propagate langsung tanpa failover ke host lain — disiplin yang sama
dengan blob oversize di sisi unduh (HB-552): oversize adalah sifat
respons, bukan kegagalan host yang transient; tanpa ini, error
terakhir akan tertutup menjadi `service/upload-failed`. Timeout
body-phase tetap berlaku lewat `bodyWithTimeout` yang sama.
Regresi: `test/fix302-media-upload-response.test.mjs` (3 tes) —
respons JSON 2 MiB di atas cap → `service/media-too-large` (jalur
stream DAN jalur fallback arrayBuffer); respons kecil tetap sukses
dengan directPath/url yang sama. Fake baru sengaja TIDAK menyediakan
`json()` sehingga ketiga tes gagal tanpa fix (jalan lama melempar
`service/invalid-response`).
**Perubahan tes legacy (dengan alasan):** enam file tes memakai fake
respons unggah `json()`-only dengan `arrayBuffer` kosong — sesudah
fix, body dibaca lewat arrayBuffer, jadi fake harus membawa byte
JSON-nya seperti Response asli:
`test/fix302-media.test.mjs`, `test/massive-services.test.mjs`
(plus tes timeout HB-530: titik stall pindah dari `json()` yang tak
pernah resolve ke `arrayBuffer()` yang tak pernah resolve — niat tes
sama, "body-phase upload stall → timeout"), `test/domains.test.mjs`
(2 fake), `test/fixall301-media.test.mjs`, `test/fixpost-media.test.mjs`,
`test/followup-media.test.mjs`. Tidak ada asersi perilaku yang diubah
selain penyesuaian mekanisme stall HB-530 itu. Gerbang penuh
sesudahnya: **1050/1050**.

---

## FASE A — deep scan critical (6 worker, semua temuan berprobe/bukti statis kedap)

Konvensi: temuan TIDAK memakai nomor HB (penomoran milik parent
sesudah verifikasi). Status: FIXED = diperbaiki di FASE B operasi ini;
ANTREAN = nyata tetapi non-critical / tidak aman difix tanpa keputusan
lebih lanjut — dicatat, tidak difix (sesuai brief).

### FIXED

- **SCAN-G1 (HIGH)** — `uploadMedia` menerima mediaKey berupa string
  32 karakter → `new Uint8Array(str)` menghasilkan kunci KOSONG yang
  dapat diturunkan publik (enkripsi media tanpa kunci nyata).
  `src/services/media.ts`. Fix: helper `resolveUploadMediaKey`
  (undefined → acak 32 B; selain Uint8Array 32 B → throw
  `service/invalid-request`); gerbang sibling `downloadMedia`
  diperketat ke `instanceof Uint8Array`. Regresi:
  `test/fix302-media.test.mjs`.
- **SCAN-X2 (HIGH)** — hostname `media_conn` dan `customUploadHosts`
  diinterpolasi verbatim ke URL fetch: SSRF + kredensial auth media
  bocor ke host yang dikendalikan peer. `src/services/media.ts`. Fix:
  helper `plainHostnameOrUndefined` (membungkus `parseMediaHost`
  HB-522) diterapkan di `dedupHostnames`, `uploadHostnames`,
  `resolveDownloadUrl` (host cache conn; komentar "trusted as-is"
  ditulis ulang), dan `uploadLimitFor` membandingkan bentuk ter-parse
  agar lookup limit tidak rusak oleh normalisasi. **Catatan jujur:**
  nilai kembali `resolveDownloadUrl` pada jalur failover saat ini
  dibuang pemanggil — di sana fix ini pengerasan pola-sama; jalur yang
  terbukti tereksploitasi adalah dedup/upload hostnames. Gabungan tes
  media 81/81. (Situs yang sama sempat digugurkan worker-G untuk
  vektor redirect-bypass yang sudah diadili ledger run-0683; vektor
  interpolasi host ini berbeda dan berprobe, maka difix.)
- **SCAN-S1 (HIGH)** — `credentialsToRawView`/`encodeCredentials`/
  `decodeCredentials` membuang 4 penanda pairing provisional
  (`pairingCode`, `pairingEphemeralKeyPair`, `pairingCodeRef`,
  `pairingCodeGeneratedAt`) → restart mempromosikan `me` placeholder
  menjadi registered, meniadakan pertahanan HB-611 untuk semua backend
  adapter. `src/store/auth-state.ts`. Fix: keempat field dibawa
  roundtrip penuh (ephemeral pair {public,private} base64; ref base64;
  generatedAt number; decode lewat `normalizeCredentials`). Regresi:
  `test/fix302-authstate.test.mjs` (memory KV + single-file + kontrol
  registered tanpa phantom marker). Batch 25/25.
- **SCAN-X1 (HIGH)** — konverter sender-key mengeluarkan state yang
  ditolak provider di setiap load (skipped >200, iteration ≥2³¹,
  keyId >2³²−1) tetapi dilaporkan `moved` → grup wedge permanen.
  `src/migration/convert.ts`. Fix di `senderKeyStateFromRecord`:
  konstanta batas provider; keyId/iteration di luar rentang → komponen
  `rejected`; entri skipped di luar rentang dibuang per-entri; skipped
  >200 dipotong ke 200 terbaru (iterasi tertinggi). Regresi:
  `test/fix302-migration.test.mjs`. Batch 25/25.
- **SCAN-T1 (HIGH)** — transport WebSocket tanpa batas ukuran pesan
  masuk: satu pesan raksasa dari peer/server jahat menghabiskan
  memori. `src/kernel/transport/ws-transport.ts`. Fix: opsi
  `maxPayload: MAX_INBOUND_MESSAGE_BYTES` (16 MiB, konstanta baru; di
  atas cap frame 10 MiB `MAX_FRAME_SIZE`) — socket menutup koneksi
  saat terlampaui, jalur reconnect menangani. Regresi di
  `test/fix302-transport.test.mjs` (rig `WebSocketServer` dari paket
  `ws`: pesan 20 MiB tidak pernah sampai ke onData, koneksi gagal,
  pesan kecil tetap sampai).
- **SCAN-T2 (HIGH) + SCAN-T3 (LOW, terlipat)** — `FrameReassembler`
  menggabungkan seluruh pending pada setiap push (kuadratik): probe
  frame 2 MiB chunk 256 B = 6.411 ms vs 77,6 ms chunk 64 KiB, dan
  frame hasil berbagi buffer dengan pending (T3). `src/kernel/session/
  noise.ts` ditulis ulang: daftar segmen + scratch accumulator, setiap
  byte disalin O(1) kali, frame hasil array baru milik sendiri.
  Perilaku lama dipertahankan persis (header zero-length dilewati;
  oversize → `session/frame-too-large` dengan `context.fatal === true`
  sesudah `reset()`; chunk non-Uint8Array → `session/bad-frame`).
  Regresi: `test/fix302-transport.test.mjs` termasuk tes performa
  <1500 ms untuk bentuk probe. Batch transport/session/client 110/110.

### ANTREAN (nyata, tidak difix operasi ini)

- **SCAN-T4 (LOW)** — decoder codec tanpa cap jumlah node total
  (`src/kernel/codec/decode.ts`); probe: frame 9,75 MiB → ±3,4 juta
  node. Mitigasi parsial sudah ada lewat SCAN-T1/T2; cap node perlu
  keputusan batas yang aman untuk stanza sah terbesar.
- **SCAN-S2 (MEDIUM)** — `SingleFileKeyValueStore` menulis file auth
  (berisi private key) tanpa mode `0o600` (0644 pada umask 022).
  `src/store/auth-state.ts`.
- **SCAN-S3 (LOW)** — distribusi sender-key dengan keyId + signing key
  sama tetapi chainKey berbeda diterima dan menimpa chain diam-diam
  (`engine-provider.ts`, `processGroupDistributionLocked`).
- **SCAN-S4 (LOW)** — notifikasi `primary_hello` tanpa ref lolos
  validasi secara vakum + membakar anggaran 3 percobaan
  companion_finish (`pairing-code.ts`).
- **SCAN-I1 (MEDIUM)** — `IdentityMap.link()` menimpa pemetaan
  LID↔PN yang sah secara diam-diam lewat attr `participant_alt`
  (identity swap). `src/identity/`.
- **SCAN-I2 (MEDIUM-LOW)** — routing respons `iq` di client
  (`routeNode`) hanya mengikat `id`, tanpa binding from/type; id
  sekuensial `v3q-N` terprediksi.
- **SCAN-I3 (LOW)** — `link()` tidak memvalidasi bentuk user-part.
- **SCAN-X3 (MEDIUM-LOW)** — BlackBox diagnostics: shape per-entri
  tanpa cap lebar + estimator byte mengecilkan ±5,7× → anggaran ring
  32 MiB tidak nyata.
- **SCAN-M1 (MEDIUM)** — paritas generate↔relay putus untuk konteks
  forwarded: parse membuang isForwarded/forwardingScore untuk semua
  tipe selain extendedText; relay membuangnya untuk semua tipe.
- **SCAN-M2 (MEDIUM-LOW)** — hasil poll: opsi bernama `__proto__`
  hilang diam-diam dari `counts` (objek polos di `poll.ts`
  getResults; BUKAN prototype pollution — sudah diverifikasi).
- **SCAN-M3 (LOW)** — parse menerima messageSecret / poll encKey
  panjang berapa pun; build/relay menolak selain 32 byte (secret
  malformed ter-commit ke store).
- **SCAN-G2 (MEDIUM)** — koleksi hasil iq tanpa cap:
  `fetchAllParticipating` (groups.ts), `fetchBlocklist`
  (contacts.ts), `fetchMessages` (newsletter.ts).
- **SCAN-G3 (MEDIUM)** — notifikasi grup `w:gp2` diterima tanpa
  verifikasi pengirim (`notifications.ts`). Prasyarat jujur: butuh
  server jahat/terkompromi atau injeksi lapisan port.

---

## HB-604 `rich-tag-card` — IMPLEMENTASI PENUH (FASE C, keputusan parent)

Fakta tercatat dari kode 2.x kita sendiri (`buildAIRichTagCard`,
`~/workspace/AunuBaileys/src/Utils/builders.ts` + `WAProto.proto`):
envelope `botForwardedMessage` Message field **104** membungkus rich
response field **97** (messageType=1 STANDARD; submessages field 2,
teks field 3, TEXT=2; contextInfo field 4: forwardingScore **21**=1,
isForwarded **22**=true, forwardedAiBotMessageInfo **56** {botJid
field 2}, forwardOrigin **67**=4 META_AI); tag di MessageContextInfo
field **35**: botMetadata field **7** (invokerJid 5, modelMetadata 10
{modelNameOverride 3}, capabilityMetadata 13 {capabilities 1,
**terpaket** — terbukti dari encode referensi `0a 02 06 07`});
messageSecret field 35/3. Enum BotCapabilityType lengkap 0..90.

Implementasi v3:
- `src/services/message-proto.ts`: ekspor `BOT_CAPABILITY_TYPES`
  (0..90), tipe `RichTagCardInput`/`RichTagCardSubmessage`, kind
  `richTagCard` pada union `ContentInput` + `CONTENT_KEYS`; validasi
  `validateRichTagCardInput` (kode `content/invalid-rich-tag-card`;
  caps nama tercatat atau integer sah, nama tak dikenal DITOLAK; cap
  lokal submessages/caps 64); encode field 104; `buildMessageProto`
  menulis field 35 berisi botMetadata kartu bersama secret; parse
  cabang 104 + penggabungan botMetadata luar (menetapkan
  `aiLabel=true`).
- `src/services/content.ts`: `buildOutgoing` menstempel
  `messageSecret` otomatis untuk kind `richTagCard` (paritas HB-502)
  TANPA menjadikannya biz-required (envelope tercatat tak membawa
  node `<biz>`).
- **TIDAK dimasukkan ke `PN_ONLY_CONTENT_KINDS`** — sesuai keputusan
  parent: keluarga botForwarded, bukan native-flow; tidak ada bukti
  kegagalan LID di implementasi mana pun yang diteliti.
- Vektor emas di `spec/content-catalog.md` (entri "Kartu tag kaya AI
  (rich-tag-card, HB-604)"), diturunkan dengan menjalankan encoder
  referensi 2.x (87 byte; v3 menulis urutan kanonik pohon: konten
  dulu, konteks terakhir — byte-set identik, urutan field berbeda).
- Regresi: `test/fix302-rich-tag-card.test.mjs` 8/8 (golden byte-exact,
  parse silang referensi, roundtrip, stempel buildOutgoing, relay
  mempertahankan tag + stempel, submessages, penolakan malformed,
  klasifikasi alamat LID tidak di-rewrite/ditahan). Regresi batch
  content/messages/builder 124/124.
- **Catatan jujur:** rendering kartu di chat `@lid` adalah uji-live
  TERTUNDA — belum terbukti, belum terbantahkan (tercatat di entri
  katalog).

---

## FASE C — implementasi dari dokumen, per item

Aturan yang dipakai: (1) wire tercatat lengkap → FULL; (2) hanya nama
+ fakta parsial → permukaan lokal tervalidasi + penolakan byte-encoding
bernama `-wire-unrecorded`; (3) tanpa fakta → DEFERRED + alasan.

### D-1481-H (history-sync on-demand) — SURFACE + named-rejection
Sumber: `recon-1481.md` + ledger (nama tipe
`PeerDataOperationRequestType`, anggota `HISTORY_SYNC_ON_DEMAND`,
field `historySyncOnDemandRequest`, enam nama field: `chatJid`,
`onDemandMsgCount`, `accountLid`, `oldestMsgId`,
`oldestMsgTimestampMs`, `oldestMsgFromMe`). Nilai numerik anggota dan
nomor field TIDAK tercatat di sumber mana pun → kategori 2.
Implementasi di `src/services/history-sync.ts` (registri lama + guard
`content/history-sync-wire-shape-deferred` tidak diubah): konstanta
nama + `HISTORY_SYNC_ON_DEMAND_FIELDS` + registri beku;
`buildHistorySyncOnDemandRequest` memvalidasi per field (error
`content/invalid-history-sync-on-demand-request` dengan
context.field; batas `onDemandMsgCount` 1..100 adalah pilihan lokal,
bukan fakta wire); `encodeHistorySyncOnDemandRequest` selalu menolak
`content/history-sync-on-demand-wire-unrecorded`. Ekspor barrel
ditambah; entri katalog ditambah di Bagian H D-1481-H
`spec/content-catalog.md`. Regresi:
`test/fix302c-history-sync.test.mjs` (11 tes); batch worker 27/27.

### D-1501-A + D-1506-A — tetap PARTIAL (named-rejection apa adanya)
Audit paritas menelusuri 9 sumber (spec v3, recon, ledger, INVENTORY,
laporan Fase 2/R2, pohon 2.x): nomor field ContextInfo
`forwardedNewsletterMessageInfo` (D-1501-A) TIDAK tercatat; nomor
field ContextInfo `isSpoiler` (D-1506-A) TIDAK tercatat (field 118
adalah field Message untuk pembungkus spoilerMessage, bukan nomor
ContextInfo). Tidak ada dasar menaikkan ke penuh tanpa mengarang
byte — pola penolakan bernama R2 dipertahankan persis.

### 19 item Fase-2 DEFERRED + keluarga INVENTORY absen — DEFERRED
Audit paritas menyimpulkan: daftar nama INVENTORY yang absen di v3
DENGAN bentuk wire lengkap tercatat di spec v3 = **NIHIL**. Semua gap
besar berstatus ABSENT-UNRECORDED (tidak ada fakta wire yang bisa
dipakai sama sekali → kategori 3):
- communities (23 nama stub `service/unsupported` di
  `src/services/unsupported.ts`), GraphQL/MetaAI (17 stub), interop
  (23 stub; `isInteropJid`/`parseInteropJid` + transport Mex
  `executeMexQuery` sudah PRESENT), managed-account (20 stub),
  registration (20 stub), privacy-Mex (7 stub di privacy.ts),
  ±28 method `aunu*` eksperimental, labels/quick-replies/profil,
  `sendPeerDataOperationMessage`, `makeInMemoryStore`,
  `useMultiFileAuthState`/`useNyxAuthState`.
Paritas terverifikasi kuat (bukan gap): konten 31/31, groups,
newsletter inti, business inti, privacy app-state, signal/identity.

### Audit silent-drop permukaan DEFERRED — 3 FLAG, semua FIXED
Mayoritas permukaan patuh (modern-constructors, status-stickers,
message-builder faset D-1487-A, link-preview videoEndCard, username
set/claim, voip offer/accept/terminate, html-app, ban-check,
newsletter-vote-poll, voice-recognition, relay-extras, scheduled).
Tiga pelanggaran nyata diperbaiki:
- **FLAG-1 (utama) `rich-menu.ts`** — header modul mengklaim header
  image + kartu carousel "validated, then reported in deferred[]"
  tetapi tipe spec tidak punya field-nya sama sekali; `header.imageUrl`
  / `spec.cards` dari pemanggil JS hilang senyap. Fix: `RichMenuHeader.
  imageUrl` (divalidasi URL http(s)) → deferred `headerImage`;
  `RichMenuSpec.cards` (`RichMenuCardSpec[]`, cap `MAX_RICH_MENU_CARDS`
  = 32) → satu entri deferred `carouselCard` per kartu dengan
  index-nya; `RichMenuBuilder.setCards` untuk paritas. Faset tidak
  di-encode (byte proto identik dengan/tanpa faset — teruji).
- **FLAG-2 `quiz-poll.ts`** — `hideVoter`/`canAddOption` non-boolean
  truthy dikoersi senyap menjadi `false` (niat menyembunyikan pemilih
  bisa hilang tanpa sinyal). Fix: validasi boolean ketat — nilai
  non-boolean bila hadir ditolak `runtime/quiz-invalid-input`.
- **FLAG-3 `photo-reactions.ts`** — stiker distinct melewati cap
  tercatat 30 dipotong senyap (`slice`). Fix: penolakan terstruktur
  `runtime/photo-reaction-too-many-stickers` dengan context
  {count, max}; tepat 30 tetap berjalan.
Regresi: `test/fix302c-deferred-surfaces.test.mjs` (4 tes); batch
terdampak (history-sync + phase2 builder/runtime + file baru) 59/59.

### Kebasian dokumen yang ditemukan (dicatat, BUKAN pekerjaan kode)
1. Klaim `spec/ledger-coverage.md` "8 event ter-emit / 106 method
   unsupported" basi — aktual 30 event ter-emit / 103 nama stub.
2. `ClientConfigOptions` (45 opsi) adalah permukaan tipe di
   `events-config.ts`, bukan `ClientOptions` aktual `createClient`.
3. Sembilan event terdeklarasi tidak pernah di-emit:
   messaging-history.set/.status, chats.lock, contacts.update,
   labels.edit, labels.association, message-capping.update, interop,
   session.watchdog.

---

## Ringkasan perubahan spec & tes legacy

- `spec/send-receive-pipeline.md` — perilaku pemulihan HB-609
  addendum 1 (bundle-dulu, abort tanpa reset) + batas abandon kunci
  per-chat (K5).
- `spec/content-catalog.md` — entri HB-604 rich-tag-card (bentuk +
  vektor emas) + lanjutan Bagian H D-1481-H (permukaan on-demand).
- Tes legacy diubah: dua `StubSignal` (lihat FASE B item 2) — alasan:
  stub mendahului permukaan bundle yang kini dipakai jalur pemulihan;
  plus enam file fake respons unggah `json()`-only (lihat FASE B item
  4, HB-638) — alasan: body unggah kini dibaca lewat arrayBuffer,
  fake harus membawa byte JSON-nya; dan titik stall tes timeout
  HB-530 pindah dari `json()` ke `arrayBuffer()`. Tidak ada asersi
  perilaku lain yang diubah/dihapus.
- File tes baru operasi ini: `test/fix302-store.test.mjs`,
  `test/fix302-messages.test.mjs`, `test/fix302-media.test.mjs`,
  `test/fix302-authstate.test.mjs`, `test/fix302-migration.test.mjs`,
  `test/fix302-transport.test.mjs`,
  `test/fix302-rich-tag-card.test.mjs`,
  `test/fix302c-history-sync.test.mjs`,
  `test/fix302c-deferred-surfaces.test.mjs`,
  `test/fix302-media-upload-response.test.mjs` (HB-638).

## Hitungan tes

| | Sebelum | Sesudah |
|---|---|---|
| Suite penuh | 992/992 | **1050/1050** (1047 sebelum HB-638, +3) |
| Build | 0 error | 0 error |
| Cek tipe | bersih | bersih |

## Penomoran parent — temuan FASE A (SCAN-n → HB) + verifikasi parent

Verifikasi parent (29 Nov 2026 ~23:55–00:05 WIB): `npm run build` 0
error (dijalankan parent); `npm test` penuh **1050/1050 lulus, 0
gagal** (dijalankan parent, durasi ±47 dtk); cek tipe bersih.
Spot-check kode parent: `resolveUploadMediaKey` (SCAN-G1),
penanda pairing provisional roundtrip (SCAN-S1),
`MAX_UPLOAD_RESPONSE_BYTES` 1 MiB + `readBoundedBody` (HB-638),
`LOCK_ABANDON_MULTIPLE` + event `messages.lock-abandoned` (K5),
kind `richTagCard` + validasi (HB-604, TIDAK di PN-only),
`reqBytes`/`reqRegistrationId` (HB-625 add.1); kesepuluh file tes
baru ada. Temuan FASE A dinomori parent sebagai berikut (temuan
FIXED terverifikasi end-to-end oleh suite + spot-check; temuan
ANTREAN terverifikasi di tingkat situs oleh parent + berprobe oleh
koordinator, dinomori agar punya referensi stabil untuk batch
berikut):

- HB-639 SCAN-G1 (HIGH, FIXED) — mediaKey string → kunci kosong
- HB-640 SCAN-X2 (HIGH, FIXED) — interpolasi hostname media_conn/customUploadHosts (SSRF)
- HB-641 SCAN-S1 (HIGH, FIXED) — penanda pairing provisional dibuang saat encode/decode creds
- HB-642 SCAN-X1 (HIGH, FIXED) — sender-key converter melaporkan state ditolak sebagai `moved`
- HB-643 SCAN-T1 (HIGH, FIXED) — pesan masuk WebSocket tanpa cap ukuran
- HB-644 SCAN-T2 (HIGH, FIXED; SCAN-T3 LOW terlipat) — FrameReassembler kuadratik + berbagi buffer
- HB-645 SCAN-T4 (LOW, ANTREAN) — decoder codec tanpa cap jumlah node total
- HB-646 SCAN-S2 (MEDIUM, ANTREAN) — SingleFileKeyValueStore menulis file auth tanpa mode 0o600
- HB-647 SCAN-S3 (LOW, ANTREAN) — distribusi sender-key menimpa chain diam-diam
- HB-648 SCAN-S4 (LOW, ANTREAN) — `primary_hello` tanpa ref membakar anggaran companion_finish
- HB-649 SCAN-I1 (MEDIUM, ANTREAN) — `IdentityMap.link()` menimpa pemetaan LID↔PN sah via `participant_alt`
- HB-650 SCAN-I2 (MEDIUM-LOW, ANTREAN) — routing respons `iq` hanya mengikat `id`
- HB-651 SCAN-I3 (LOW, ANTREAN) — `link()` tidak memvalidasi bentuk user-part
- HB-652 SCAN-X3 (MEDIUM-LOW, ANTREAN) — BlackBox diagnostics: shape per-entri tanpa cap lebar
- HB-653 SCAN-M1 (MEDIUM, ANTREAN) — paritas generate↔relay putus untuk konteks forwarded
- HB-654 SCAN-M2 (MEDIUM-LOW, ANTREAN) — opsi poll `__proto__` hilang diam-diam dari `counts`
- HB-655 SCAN-M3 (LOW, ANTREAN) — parse menerima messageSecret/poll encKey panjang berapa pun
- HB-656 SCAN-G2 (MEDIUM, ANTREAN) — koleksi hasil iq tanpa cap (fetchAllParticipating/fetchBlocklist/fetchMessages)
- HB-657 SCAN-G3 (MEDIUM, ANTREAN) — notifikasi grup `w:gp2` tanpa verifikasi pengirim

Nomor bebas berikutnya sesudah operasi ini: **HB-658**. HB-625
addendum 2 (run-1525, LOW) BELUM masuk batch ini — koordinator
telah selesai saat temuan itu tiba; ditangani follow-up kecil
terpisah sebelum publish (lihat catatan parent).

## Yang sengaja TIDAK dikerjakan (sesuai brief)

Publish npm + push git (pekerjaan parent); D-1475-A, D-1504-A/D-1505-A
(sudah selesai di R2), O-1511-A, O-1437-A (HELD), child `<invite>`
gp2, 19 item Fase-2 untuk implementasi wire penuh (nomor field tidak
tercatat — mengarang byte dilarang), seluruh ANTREAN scan di atas,
pohon 2.x / Tenka / AunuMD.

## Follow-up HB-625 addendum 2

**Status: FIXED (30 Nov 2026 ~00:05 WIB, koordinator follow-up).**
`InMemorySignalStore` (`src/signal/memory-store.ts`) menerima nilai
tak tervalidasi di enam batas save, sementara adapter KV di
`src/store/auth-state.ts` menolak semuanya. Semua guard baru
melempar `signal/invalid-record` — kode yang sama dengan guard
addendum 1 di store ini (adapter memakai kodenya sendiri,
`auth-state/invalid-record` / `auth-state/invalid-id`).

- `savePreKeyHighWater` (:~286) — `reqId` baru (non-negative safe
  integer, domain yang sama dengan `reqId` adapter); string `'200'`
  dan pecahan `35.5` kini ditolak di batas, bukan disimpan lalu
  meledak sebagai `signal/prekey-failed` saat engine re-seed dan
  mint dengan startId hasil konkatenasi string. `reqRegistrationId`
  kini mendelegasikan ke `reqId` yang sama (pesan tidak berubah).
- `savePreKey` / `saveSignedPreKey` — `copyPreKey` kini memvalidasi
  `keyId` via `reqId` (keyId `'x'` / `-1` / `1.5` ditolak; material
  kunci tetap divalidasi `reqBytes` seperti sebelumnya).
- `saveSenderKeyState` — `copySenderKeyState` kini memvalidasi
  `keyId`, `iteration`, dan `iteration` tiap entri
  `skippedMessageKeys` via `reqId` (keyId `-1`, iterasi `NaN`
  ditolak).
- `saveSession` (:~309) — alamat harus string tak-kosong; cek
  `serialized` non-string dari addendum 1 TIDAK disentuh.
- `savePeerIdentity` (:~332) — identifier harus string tak-kosong;
  cek `reqBytes` pada material kunci dari addendum 1 TIDAK disentuh.

Tes regresi baru `test/fix302b-hb625add2.test.mjs` — **5 tes**:
mark `'200'`/`35.5`/`-1`/`NaN` ditolak + mark lama bertahan +
monotonisitas utuh; bundle tetap mint `[301, 302]` sesudah save
`300` yang didahului penolakan `'200'`; kelima batas pendukung
menolak; save valid tetap bekerja. **Fail-without-fix terbukti:**
dengan guard dikembalikan sementara ke kode lama, kelima tes gagal
(0/5); sesudah fix dipulihkan, 5/5 lulus.

**Gerbang:** `npm run build` 0 error; `npm test` penuh
**1055/1055 lulus, 0 gagal** (baseline 1050/1050, +5); cek tipe
bersih. Tidak ada tes legacy yang diubah.

## Follow-up HB-541 addendum 1

**Status: FIXED (30 Nov 2026 ~00:15 WIB, koordinator follow-up
kedua).** Cabang rotasi `handleGroupRetryReceipt`
(`src/services/messages.ts:2214-2297`) menimpa record
`distributionDelivered` dengan `{ keyId, members: [requester] }`
saja — anggota lain yang memegang rantai lama terhapus dari record,
sehingga retry receipt mereka sesudahnya ditolak DIAM-DIAM (0
stanza, 0 event, early-return `:2232`) sampai group send berikut
memasok ulang. Probe run-1526 membuktikan faset ini (parent re-run
byte-identik, rc 0).

**Bentuk fix (menyimpang dari kata-kata harfiah brief dengan
alasan):** brief menyarankan "merge requester ke previous member
set, keyed on new keyId". Diterapkan harfiah, itu berarti
`members = anggota lama ∪ {requester}` di bawah keyId BARU — dan
jalur kirim grup (`ensureGroupDistribution`) akan melewatkan mereka
semua pada kirim berikut, padahal mereka hanya memegang rantai
LAMA: itulah persis kegagalan HB-541-main (record palsu →
non-delivery diam-diam). Yang diterapkan sebagai gantinya:
record kini membawa `previousMembers?: Set<string>` — anggota
rantai lama yang masih berutang rantai baru. Gate retry
menerima anggota di `members` ATAU `previousMembers`; pada
rotasi, anggota lama (members ∪ previousMembers, minus
requester) dibawa maju sebagai `previousMembers`; tiap anggota
naik ke `members` hanya sesudah re-send-nya sendiri resolve
(record di-baca-ulang dulu sebelum promosi, karena record bisa
diganti saat send in-flight). Group send tidak memakai field
ini untuk keputusan skip — ia menulis ulang seluruh record saat
memasok ulang, jadi field ikut terhapus. Perilaku HB-541-main
tetap utuh (record ditulis hanya SESUDAH send resolve); logika
cap retry (HB-555/MS-004) dan per-chat lock TIDAK disentuh.

**Caveat jujur:** dua retry bersamaan sesudah satu rotasi masih
berebut record seperti sebelumnya (last-writer-wins pada objek
record) — bedanya, yang kalah kini mendarat di `previousMembers`
(bukan hilang): retry-nya tetap dijawab, dan kirim grup berikut
paling buruk memasok ulang secara redundan (aman, bukan
silent-ignore). Perilaku lock per-chat tidak diubah sesuai brief.

Tes regresi baru `test/fix302b-hb541add1.test.mjs` — **3 tes**:
retry pasca-rotasi anggota non-requester DIJAWAB + kirim grup
berikut tidak double-supply; anggota yang tidak pernah retry
tetap dipasok ulang pada kirim grup berikut (penjaga terhadap
merge naif); rotasi kedua membawa anggota yang masih berutang
ke depan (B dan C bergantian). **Fail-without-fix terbukti:**
dengan gate dikembalikan sementara ke members-only, tes 1 dan 3
gagal (timeout menunggu distribusi — silent ignore terproduksi
ulang); tes 2 lulus di kedua versi, sesuai desain (ia penjaga
regresi, bukan penanda cacat). Sesudah fix dipulihkan, 3/3 lulus.

**Gerbang:** `npm run build` 0 error; `npm test` penuh
**1058/1058 lulus, 0 gagal** (baseline 1055/1055, +3); cek tipe
bersih. Tidak ada tes legacy yang diubah.
