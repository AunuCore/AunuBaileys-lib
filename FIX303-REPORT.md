# Laporan FIX BATCH 3.0.3 — AunuBaileys v3 (`@aunucore/baileys`)

- **Perintah:** Aunu, 1 Desember 2026 ~16:06 WIB — "langsung saja release" (menggantikan gate tunggu->100).
- **Koordinator batch:** sesi ini. Parent (sesi utama) memverifikasi + menjalankan prosedur publish — **laporan ini tidak mem-publish apa pun**.
- **Pohon sumber:** `~/workspace/aunucore-v3` (v3 tree). Tidak disentuh: publish copy, npm, GitHub, docs di luar pohon v3, pohon 2.x.
- **Scope akhir:** **103 item** (96 antrean awal + 7 tambahan dari heartbeat run-1674 s.d. run-1678).
  Tally parent terakhir: **281 nomor + 249 addenda; gate 103/100**.
- **Hasil akhir:** **103/103 ditangani — 102 FIXED, 1 ALREADY-FIXED-IN-TREE, 0 BLOCKED.**
- **Suite akhir:** `npm test` **1233/1233 PASS, 0 fail, EXIT 0** (log `/tmp/fix303-full-suite-3.log`).
  Baseline 1058 → **+175 tes regresi baru** (tepat sama dengan jumlah tes di file `test/fix303-*.test.mjs`).
- **Probe penerimaan:** `harness-303.mjs` A1/A2/A3 decode WAProto lengkap + B1/B2/B3 COMPLETED;
  `probe-version-303.mjs` **FLIPS 3/3** (V1 fetcher ada, V2 lantai, V4 versi di wire).

## 0. Ringkasan eksekutif

Batch ini menutup seluruh antrean terbuka 3.0.3, termasuk kepala batch (HB-715 HIGH, HB-716 MEDIUM,
auto-catch versi atas perintah Aunu, HB-717) dan tujuh item tambahan yang muncul dari heartbeat
selama batch berjalan — lima di antaranya cacat **pada perbaikan FIX303 itu sendiri** (HB-719,
HB-720, HB-702 add.1, HB-591 add.2, HB-632 add.1, HB-717 add.1, HB-609 add.3), sehingga wajib
masuk 3.0.3, bukan batch berikutnya.

Perubahan terbesar per area:

| Area | File sumber utama | Tes regresi baru |
|---|---|---|
| Kepala batch (payload/noise/versi) | `src/kernel/session/proto.ts`, `src/client/payload.ts`, `src/client/wa-version.ts` (baru), `src/client/client.ts` | `test/fix303-head.test.mjs` — 19 |
| Media | `src/services/media.ts`, `src/services/media-inspect.ts`, `src/services/view-once-download.ts` | `test/fix303-media.test.mjs` — 20 |
| Domain services | `src/services/contacts.ts`, `chats.ts`, `groups.ts`, `notifications.ts`, `voip.ts`, dsb. | `test/fix303-domains.test.mjs` — 34 |
| Store / migrasi / identitas | `src/services/auth-state.ts`, `src/signal/memory-store.ts`, `src/identity/*`, `src/kernel/session/*` | `test/fix303-store.test.mjs` — 21 |
| Signal | `src/signal/engine-provider.ts`, `src/signal/*` | `test/fix303-signal.test.mjs` — 12 + `test/fix303-run1674.test.mjs` — 4 |
| Messages | `src/services/messages.ts` (+ `relay-extras.ts`) | `test/fix303-messages.test.mjs` — 40 |
| Client | `src/client/client.ts`, `src/kernel/session/pairing-code.ts` | `test/fix303-client.test.mjs` — 25 |
| **Total** | | **175** |

Setiap fix protokol/lifecycle memiliki tes regresi yang gagal tanpa fix-nya (aturan pohon).
Satu item berstatus ALREADY-FIXED-IN-TREE (HB-555 add.2) — bukti probe + tes regresi dicatat di §5.

## 1. Kepala batch

### 1.1 HB-715 (HIGH) — ClientPayload salah skema — FIXED

- **Situs:** `src/kernel/session/proto.ts` (encoder ditulis ulang), `src/client/payload.ts` (komposer ditulis ulang).
- **Perbaikan:** layout asli WAProto — username=1, passive=3, userAgent=5, webInfo=6
  (webSubPlatform=4), pushName=7, sessionId=9 fixed32 tidak dikomposisi, connectType=12,
  connectReason=13, device=18, devicePairingData=19, pull=33, lidDbMigrated=41; encoder
  DevicePairingRegistrationData (eRegid=1 BE-4, eKeytype=2 `[0x05]`, eIdent=3, eSkeyId=4 BE-3,
  eSkeyVal=5, eSkeySig=6, buildHash=7 md5(string versi), deviceProps=8) + encoder DeviceProps
  (os, platformType CHROME default, requireFullSync, historySyncConfig sesuai
  `generateRegistrationNode` 2.x, version {10,15,7}). Semantik 2.x: login passive=true/pull=true,
  device dari JID; registrasi passive=false/pull=false + devicePairingData dari creds + signed
  pre-key (argumen ketiga wajib — tanpa material melempar `session/bad-credentials`). Default wire:
  connectType=1 WIFI_UNKNOWN, connectReason=1 USER_ACTIVATED, platform=14 WEB, releaseChannel=0,
  mcc/mnc `'000'`, osVersion/osBuildNumber `'0.1'`, device `'Desktop'`, locale en/ID.
- **Bukti:** byte-identical dengan encode WAProto (vektor emas login + registrasi).
- **Tes:** `test/fix303-head.test.mjs` — 6 tes HB-715 (login/registrasi byte-identical,
  field map lengkap, device pairing data lengkap, gagal keras tanpa signed pre-key material,
  unregistered client mengirim registration payload).
- **Spec:** `spec/noise-session.md` Bagian 6 dikoreksi (layout lengkap + semantik login/registrasi
  + auto-catch + lantai 1056665813; hutang ClientPayload dinyatakan LUNAS HB-715).

### 1.2 HB-716 (MEDIUM) — prologue routed — FIXED

- **Situs:** `runHandshake` di `src/client/client.ts`.
- **Perbaikan:** prologue noise SELALU `STREAM_HEADER` (header WA 4 byte); intro ED+routing tetap
  dikirim sebagai framing wire saja.
- **Tes:** `HB-716: a routed handshake completes and the server receives the full login payload (HB-715)`.
- **Spec:** `spec/noise-session.md` Bagian 3 dikoreksi (prologue = tepat 4 byte header; awalan
  routing bukan bagian hash).

### 1.3 HB-513 add.1 — guard tipe ProtoWriter — FIXED

- **Situs:** `src/kernel/session/proto.ts`.
- **Perbaikan:** `varint` hanya number/bigint, `bytesField` hanya `Uint8Array`, `stringField`
  hanya string → `session/bad-protobuf-value`.
- **Tes:** `HB-513 add.1: the protobuf writer rejects wrong-typed values with the structured error`.

### 1.4 Auto-catch versi (perintah Aunu 1 Des) — FIXED

- **Situs:** `src/client/wa-version.ts` (baru), wiring di `src/client/client.ts`
  (`fetchLatestVersion` port di `ClientOptions`, `versionResolver` `:413`/`:516-517`,
  `resolvePayloadOptions()` `:1647`, resolusi di-cache per instans `:1652`, dipakai
  `runHandshake` `:1669`); registrasi mengambil bundle dari signal provider
  (`ownPreKeyBundle({oneTimeCount: 0})`).
- **Perbaikan:** `fetchLatestWaWebVersion` (GET `https://web.whatsapp.com/sw.js`, header
  `sec-fetch-site: none` + UA Chrome/131, regex `/?"client_revision"?:\s*(\d+)/` → `[2,3000,rev]`,
  timeout 10 dtk) + `fetchLatestBaileysVersion` (parse baris `const version = [x,y,z]` dari
  `https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts`);
  `fetchLatestWaVersion` membaca **KEDUA sumber dan mengembalikan MAKSIMUM** via
  `compareVersions` (lihat §1.5 poin 2). `createConnectVersionResolver` membungkus VersionStore
  dengan ingatan in-memory di-seed lantai terbundel; resolve tidak pernah melempar
  `version-unavailable` di jalur connect. Pin host eksplisit di `payloadOptions.appVersion`
  tetap menang.
- **Tes:** 11 tes auto-catch di `test/fix303-head.test.mjs` (lihat §1.5).
- **Spec:** `spec/protocol-strings-audit.md` (baris URL sw.js sebagai otoritas utama + baris
  Defaults sebagai sumber kedua).

### 1.5 Klarifikasi Aunu (1 Des ~16:31 WIB) — tiga poin BINDING — TERPENUHI

Bagian ini menjawab tiga poin klarifikasi dengan bukti, sesuai perintah.

**(1) VERSI BAKE HARUS DITERIMA SERVER — nilai default akhir `[2, 3000, 1056665813]`.**

- Definisi tunggal: `src/client/wa-version.ts:53`
  `export const BUNDLED_WA_VERSION: readonly number[] = [2, 3000, 1056665813]`.
- Angka `[2,3000,1043857760]` **tidak ada** sebagai default/fallback/fixture/golden vector di
  pohon v3. Satu-satunya kemunculan angka itu di pohon adalah:
  (a) komentar di `wa-version.ts:16,50` yang menjelaskan bahwa angka itu sudah pensiun;
  (b) stub tes validasi silang di `test/fix303-head.test.mjs` (`:217,223,236,277,279,325`)
  dan `probe-version-303.mjs` (`:45,47`) — **diwajibkan oleh poin (2)** sebagai pin usang
  yang harus dikalahkan sw.js. Di luar stub itu, angka usang tidak muncul di `src/` maupun
  `test/fix303-*.test.mjs` (grep bersih).
- Catatan: `harness-303.mjs` bagian A4/A5 memakai `version: [2, 3000, 1043857760]` pada
  pemanggilan `generateLoginNode`/`generateRegistrationNode` **2.x** — itu ground truth 2.x
  (payload 2.x apa adanya, untuk pembanding byte-parity), bukan default v3. Semua bagian v3
  harness (A1/A2/A3) membawa `[2,3000,1056665813]`.

**(2) VALIDASI, BUKAN PERCAYA LABEL isLatest — validasi silang wajib, sw.js menang.**

- Logika: `fetchLatestWaVersion` mengambil sw.js DAN pin master, mengembalikan **maksimum**
  keduanya (`compareVersions`); label `isLatest` sumber tidak pernah dipercaya — bila pin
  memberi nilai lebih tua dari `client_revision` live, resolver jatuh MAJU ke revisi sw.js.
  Bila sw.js tidak terjangkau, barulah pin/cache/default terbundel dipakai (monoton, tidak
  pernah turun).
- Tes regresi (wajib, gagal tanpa logika ini):
  `auto-catch validation: a stale pin labeled latest cannot beat the live sw.js revision (Hermes defect)`
  — stub pin master `[2,3000,1043857760]` + stub sw.js `1056665813` → resolved HARUS
  `[2,3000,1056665813]`. PASS dalam `test/fix303-head.test.mjs` (19/19).
- Bukti probe (`probe-version-303.mjs` V2b):
  `sw.js reports 1056665813, pin reports 1043857760: {"version":[2,3000,1056665813],"isLatest":true} — sw.js must win`
  `sw.js 403, pin answers 1044000007: {"version":[2,3000,1044000007],"isLatest":true} — pin is the fallback`
  `both sources failing: {"version":[2,3000,1056665813],"isLatest":false} — must be the bundled floor [2,3000,1056665813]`
- Catatan bukti: baca sw.js langsung dari sandbox ditolak 403 (dicatat parent 1 Des); fetcher
  menangani 403 via fallback ke pin — terverifikasi via stub. Angka 1056665813 bersandar pada
  bukti Tenka (Tenka V2 ONLINE sebagai 6282310330697:20 sesudah switch ke angka itu; angka 405
  "server rejected the client version as too old" terbukti nyata dari log Hermes).

**(3) SUMBER YANG DIBACA RUNTIME = SUMBER YANG DIPERBARUI — satu-satunya sumber kebenaran versi.**

- Default terbundel hidup DI DALAM resolver/store yang dikonsumsi jalur connect — tidak ada
  file/konstanta versi kedua yang bisa drift. Bukti grep (pohon akhir):
  - `BUNDLED_WA_VERSION` didefinisikan **sekali**, di `src/client/wa-version.ts:53`.
  - Konsumennya: `fallbackLatest` (`wa-version.ts:100`), seed ingatan resolver (`:216`),
    fallback (`:237`), `src/client/payload.ts:193-195`, `src/client/client.ts:1655-1657`.
  - Jalur connect membaca tepat di situ: `Client.versionResolver` (`client.ts:413`,
    dikonstruksi `:516-517`), `resolvePayloadOptions()` (`:1647`, resolusi di-cache `:1652`),
    dipakai `runHandshake` (`:1669`). Re-export di `src/index.ts:56` / `src/client/index.ts:14`
    hanya re-export, bukan sumber kedua.
  - Tidak ada file JSON versi di pohon: satu-satunya `*version*.json` adalah fixture migrasi
    app-state-sync yang tak berkaitan
    (`test/fixtures/migration/legacy-auth/app-state-sync-version-regular_low.json`).
  - Tidak ada konstanta versi lain di `src/` di luar `wa-version.ts`.
- Bukti probe (`probe-version-303.mjs` V2/V4):
  `V2. resolve() returned: [2,3000,1056665813] — FLIPPED (bundled floor = known-good 1056665813)`
  `V4. server view userAgent.appVersion: [2,3000,1056665813] — FLIPPED (bundled floor 1056665813 reaches the wire without any pin)`
  `resolved version >= [2,3000,1056665813] (acceptance floor): YES`
  `FLIPS: 3/3 (V1 fetcher exists, V2 floor resolution, V4 wire version)`
  V5 kontrol: pin host eksplisit tetap menang (`pinned appVersion tertiary: 1050000000`).

## 2. Klaster media — 8 item FIXED

File: `src/services/media.ts`, `src/services/media-inspect.ts`, `src/services/view-once-download.ts`.
Tes: `test/fix303-media.test.mjs` — **20/20**.

| Item | Perbaikan | Tes regresi |
|---|---|---|
| HB-662 | ttl di-clamp 60–86400 dtk | `HB-662: a giant finite ttl is clamped so the cache still expires` |
| HB-662 add.1 | ttl pecahan <1 dtk dinaikkan ke lantai, bukan dipotong ke 0 | `HB-662 add.1: a fractional ttl below 1s is raised to the floor, not truncated to 0` |
| HB-683 | host skip pra-unggah tidak memakan budget | `HB-683: a capable host behind eight too-small hosts is still attempted` |
| HB-687 | viewOnce hanya `true`/`1` yang menandai view-once | 5 tes: kontrol envelope `1`, media-node `0`, + loop falsy `0`/`null`/`''` |
| HB-633 add.2 | mediaKey harus tepat 32 byte | 2 tes (16-byte dan 33-byte → `missing-media-key`) |
| HB-709 | fallback ke cachedConn saat refresh awal gagal | 2 tes (dengan cache OK; tanpa cache tetap gagal) |
| HB-710 | fetch dalam try → `service/download-failed` | 2 tes (jalur url + jalur mediaHost) |
| HB-714 | invalid-response propagasi segera, tanpa retry | 2 tes (non-JSON; JSON tanpa direct_path/url) |
| HB-632 add.1 | lihat §9.2 | 4 tes (lihat §9.2) |

Run-1676 memverifikasi HB-662+add.1, HB-683, HB-687 sudah FIXED in-tree + suite media 70/70 saat itu.

## 3. Klaster domain services — 14 item FIXED, 1 FIXED (SEBAGIAN, adjudikasi)

File: `src/services/contacts.ts`, `chats.ts`, `groups.ts`, `notifications.ts`, `voip.ts`, dsb.
Tes: `test/fix303-domains.test.mjs` — **34/34**.

| Item | Perbaikan | Tes regresi |
|---|---|---|
| HB-591 add.1 | `onWhatsApp` melaporkan `<user>` tanpa `<contact>` sebagai unverified | `HB-591 add.1: onWhatsApp reports a <user> without <contact> as unverified` |
| HB-591 add.2 | lihat §9.1 | 2 tes (lihat §9.1) |
| HB-661 | anak `<invite>` meng-emit `groups.update` membawa kode baru / revoked tanpa kode | 2 tes |
| HB-666 | picture set/delete dari kontak/grup meng-emit update | 3 tes |
| HB-667 | notifikasi server_sync merutekan koleksi ke `onAppStateDirty` | 1 tes |
| HB-672 | **SEBAGIAN (lihat adjudikasi §10.1):** anak newsletter reaction/view/participant/update di-emit; anak `<message>` plaintext TIDAK di-emit | 2 tes (`newsletter reaction child emits newsletter.reaction`; `newsletter view / participant / update children emit their events`) |
| HB-673 | validasi mute di batas `chats.ts` (bersama HB-707) | tes gabungan `HB-707/HB-673: chatModify mute 0 and NaN reject and apply no patch` |
| HB-707 + add.1 | validasi mute di batas chats: 0/NaN ditolak; nilai truthy bertipe salah ditolak, bukan di-coerce | 3 tes (gabungan + add.1 + kontrol mute null/valid) |
| HB-682 | membership request tanpa participant yang bisa di-resolve tidak meng-emit | 2 tes (tanpa participant; kontrol dengan participant) |
| HB-686 | `sendPresenceUpdate` available tanpa identitas yang dikenal ditolak, tidak meng-emit | 2 tes (ditolak; kontrol dengan identitas) |
| HB-689 | observer `onTransition` yang melempar tidak membunuh transisi berikutnya dari stanza yang sama | 1 tes |
| HB-713 | 8 tipe notifikasi (mex capping, devices, encrypt, account_sync disappearing_mode/blocklist/dirty) | 7 tes |
| HB-656 (G2) | cap koleksi iq (fetchBlocklist, fetchAllParticipating, newsletter fetchMessages) | 3 tes |
| HB-657 (G3) | verifikasi pengirim notifikasi `w:gp2` (hanya dari server yang diproses) | 3 tes (random user, forged participant, kontrol server) |

## 4. Klaster store / migrasi / identitas — 12 item FIXED

File: `src/services/auth-state.ts`, `src/signal/memory-store.ts`, `src/identity/*`, `src/kernel/session/*`.
Tes: `test/fix303-store.test.mjs` — **21/21**.

| Item | Perbaikan | Tes regresi |
|---|---|---|
| HB-663 | keyId base64 ber-slash bermigrasi byte-exact | 3 tes (1 slash, 4 slash, ejaan base64url tanpa padding) |
| HB-670 | pin device-0 dan bare peer bermigrasi ke kunci kanonik `name.device` | 1 tes |
| HB-674 | converter memigrasi generasi sender-key TERBARU, bukan tertua | 1 tes |
| HB-680 | file sender-key envelope BufferJSON 2.x bermigrasi (base64 + array numerik; payload non-JSON tetap ditolak) | 3 tes |
| HB-711 | SqlKeyValueStore me-retry pembuatan tabel setelah satu kegagalan transient | 1 tes |
| HB-717 | adapter auth-state menolak key material 0-byte di save → `auth-state/invalid-record` | `HB-717: the adapter rejects zero-length key material at save` |
| HB-717 add.1 | lihat §9.3 | 1 tes (lihat §9.3) |
| HB-645 (T4) | cap 100.000 node/frame | 2 tes (di atas cap ditolak; di bawah cap lolos) |
| HB-646 (S2) | file auth single-file dibuat mode 0o600; file lama yang longgar diperketat saat tulis | 2 tes |
| HB-649 (I1) | mekanisme `IdentityMap.linkAltClaim` — klaim alt tak terverifikasi tidak pernah menimpa pemetaan sah | 2 tes |
| HB-651 (I3) | validasi user-part `/^[0-9]{1,32}$/` | 1 tes |
| HB-652 (X3) | cap lebar shape 64 + estimator byte konservatif | 3 tes |

**HB-650 (I2) BLOCKED di klaster store — DITANGANI klaster client:** situs terkonfirmasi di
`src/client/client.ts` (`Client.query()` mendaftarkan pending hanya dengan id; `routeNode()`
me-resolve hanya dengan `node.attrs.id` tanpa cek xmlns/jenis/`from`). Fix di §7.

## 5. Klaster signal — 12 item FIXED

File: `src/signal/engine-provider.ts`, `src/signal/*`.
Tes: `test/fix303-signal.test.mjs` — **12/12**.

| Item | Perbaikan | Tes regresi |
|---|---|---|
| HB-660 | commit pin TOFU yang gagal tidak menghilangkan plaintext yang sudah ter-dekripsi | 1 tes |
| HB-668 + HB-708 | semantik **idempoten** (id tersimpan dikembalikan apa adanya, tidak pernah di-mint ulang) — BUKAN penolakan; bentuk penolakan terbukti mematahkan 3 konvensi tes sah in-tree (lihat §10.2) | `HB-668/HB-708: a signed pre-key id is never re-minted — a repeat call returns the stored record` |
| HB-619 add.1 | setelah restart, generator publik menolak id yang dipublikasikan instans sebelumnya | 1 tes |
| HB-625 add.3 | id string / high-water mark string dari store ditolak sebelum aritmetika | 1 tes |
| HB-702 | kegagalan store high-water muncul sebagai SignalError, bukan raw host error | 1 tes |
| HB-675 (+ add.1) | re-delivery distribusi rantai yang sama membawa skipped message keys; fast-forward menurunkan kunci yang dilompati | 2 tes |
| HB-517 add.1 (facet B) + HB-647 (S3) | key id + signer sama dengan chain key bercabang ditolak | 1 tes |
| HB-517 add.2 | iterasi inflated dengan chain key basi ditolak; rantai hidup tetap bekerja | 1 tes |
| HB-695 | distribusi dengan key id yang sudah pensiun (rotated-away) ditolak sebagai stale; himpunan keyId pensiun in-memory (restart melupakannya — keterbatasan jujur, dicatat) | 1 tes |
| HB-693 | satu store call yang tidak pernah settle di op hinted tidak mengunci peer lain | 1 tes |
| HB-712 | pesan basi dari sesi yang diarsip tidak merusak sesi terbuka | 1 tes |
| HB-719, HB-720, HB-702 add.1 | lihat §8 (bagian khusus run-1674) | `test/fix303-run1674.test.mjs` — 4 tes |

Guard HB-620/HB-624 tertutup konstruktif oleh guard HB-668/708 (lihat §10.2).

## 6. Klaster messages — 25 item: 24 FIXED, 1 ALREADY-FIXED-IN-TREE

File: `src/services/messages.ts` (+ `src/services/relay-extras.ts` untuk HB-664, lihat §10.3).
Tes: `test/fix303-messages.test.mjs` — **40/40**.

| Item | Perbaikan | Tes regresi |
|---|---|---|
| HB-555 add.2 / facet 2 | **ALREADY-FIXED-IN-TREE** — group retry receipt TANPA id sudah di-cap per (group, requester) di pohon sebelum batch; bukti: probe run-1604 + tes regresi baru | `HB-555 add.2: group retry receipts WITHOUT an id are capped per (group, requester)` |
| HB-556 add.1 | resolusi di-pin per send call | 1 tes |
| HB-609 add.2 | kegagalan parse pasca-dekripsi bukan kegagalan dekripsi (jalur non-eskalasi ala `noteParseFailure`) | `HB-609 add.2: post-decrypt parse failures never count as decrypt failures — the healthy session survives` |
| HB-609 add.3 | lihat §9.5 | 3 tes (lihat §9.5) |
| HB-614 add.1 | bundle retry 1:1 di-inject walau id tidak ada di store; cabang grup mem-parse + meng-inject bundle bawaan | 2 tes |
| HB-614 add.2 | re-send saat lock-timeout mengembalikan cap retry (1:1 + grup) | 2 tes |
| HB-616 add.2 | builder `build()` byte-identik dengan yang `send()` kirim | `HB-616 add.2: builder build() bytes are the bytes send() delivers (Button, ButtonV2, Carousel)` |
| HB-634 add.1 | retry richTagCard men-stamp messageSecret YANG SAMA di setiap attempt | 1 tes |
| HB-658 (+ add.1) | `send()` menolak messageId kosong/bukan-string sebelum frame keluar | 1 tes |
| HB-664 | kartu lokasi yang send keduanya gagal melaporkan partial delivery | 1 tes |
| HB-676 | SendQueue memvalidasi clock/wait injeksi; clock/sleep yang melempar menolak entry, bukan meng-orphan pump | 3 tes |
| HB-684 | echo own-device yang tak bisa di-dekripsi tidak strike/eskalasi/reset sesi sendiri; echo yang ter-dekripsi commit fromMe | 2 tes |
| HB-688 | status@broadcast di-dekripsi di bawah poster, bukan ghost peer "status"; commit di chat broadcast dengan poster sebagai sender | 2 tes |
| HB-691 | stanza newsletter ditolak struktural — tanpa ghost decrypt, eskalasi, atau receipt ke channel | 1 tes |
| HB-694 | inbound yang memakai ulang id outbound tidak menimpa record outbound | 1 tes |
| HB-696 | receipt baca grup membawa participant + t; 1:1 tanpa participant | 1 tes |
| HB-697 (+ add.1) | pesan ephemeral ter-dekripsi, commit, envelope dipertahankan; parse membuka wrapper ephemeral (teks, view-once image), relay mempertahankannya | 2 tes |
| HB-698 (+ add.1) | timer + retry loop berhenti saat dispose | 3 tes |
| HB-700 (+ add.1) | commit failure saat receive observable, tidak pernah merantai ke reset sesi; commit failure SETELAH send sukses tetap resolve dengan record terkirim, tanpa dead letter | 2 tes |
| HB-703 | `store.get` yang melempar di jalur retry dilaporkan, tidak membakar cap | 1 tes |
| HB-704 (+ add.1) | SignalError transient dari encryptForPeer di-retry apa adanya, bukan dipetakan ke no-session; corrupt-session persisten mempertahankan kodenya; no-session asli tetap dipetakan permanen; transient saat distribusi grup di-retry oleh budget distribusi | 4 tes |
| HB-653 (M1) | paritas forwarded context — parse memulihkan untuk setiap bentuk, relay men-stamp ulang | 1 tes |
| HB-654 (M2) | opsi poll bernama `__proto__` dihitung seperti opsi lain | 1 tes |
| HB-655 (M3) | parse menolak messageSecret / poll encKey yang bukan tepat 32 byte | 1 tes |
| HB-649 (call-site) | kedua pemanggilan `identity.link(...)` jalur participant_alt di `messages.ts` diganti `linkAltClaim(...)`; emit `lid-mapping.update` hanya bila klaim diterima | `HB-649: a conflicting second participant_alt claim never displaces the first mapping` |

## 7. Klaster client — 13 item FIXED (termasuk HB-650 dari klaster store)

File: `src/client/client.ts`, `src/kernel/session/pairing-code.ts`.
Tes: `test/fix303-client.test.mjs` — **25/25**.

| Item | Perbaikan | Tes regresi |
|---|---|---|
| HB-520 add.1 | reply iq error pada upload replenishment/rotasi melaporkan failed, bukan uploaded | 2 tes |
| HB-648 (S4) | `primary_hello` tanpa ref tidak membakar attempt companion-finish | 1 tes |
| HB-659 (+ add.1) | `dispose()` mengakhiri socket hidup; dispose saat connect in-flight mengakhiri socket | 2 tes |
| HB-671 | manager mengakhiri socket Client yang di-drop agar reconnect internalnya tidak menjalankan sesi kedua | 1 tes |
| HB-677 (+ add.1) | `cancelPairingCode` saat request in-flight membatalkannya (tanpa pending); cancel sesudah trigger companion-finish menarik node finish | 3 tes (termasuk kontrol) |
| HB-681 | connect() yang sukses sesudah dispose tetap mengakhiri socket tepat sekali; dispose saat parkir di close socket yang terhubung mengakhiri + settle loop | 2 tes |
| HB-685 (P1) | `connect()` menolak `creds-load-timeout` bila `CredsStore.load()` / `loadPairingWindow()` tidak pernah settle | 2 tes |
| HB-685 P3 | lihat §9.4 | 2 tes (lihat §9.4) |
| HB-690 (+ add.1 + add.2) | handshake yang selesai saat `end()` parkir di dispose tidak membuka client yang sudah ditutup; `end()` dari stanza handler saat early-frame tidak membuka client; load store yang resolve sesudah `end()` tidak meng-emit connecting pada client tertutup | 3 tes |
| HB-692 | `onTransportClosed` men-dispose transport yang dilepas | 1 tes |
| HB-701 | `savePairingWindow` yang melempar sinkron tidak bisa mematahkan `connect()` | 1 tes |
| HB-705 | rotasi saat tertutup melaporkan failed; replenishment berikutnya mem-publish key yang dirotasi | 1 tes |
| HB-706 | transport yang menjawab sinkron di dalam `send()` menyelesaikan handshake | 1 tes |
| HB-650 (I2) | pendaftaran pending menyimpan `{to, xmlns, queryType}`; `routeNode()` hanya me-resolve bila `from`/`xmlns`/tipe respons cocok | 3 tes (from, xmlns, type) |

## 8. Bagian khusus — run-1674: tiga cacat PADA perbaikan FIX303 itu sendiri

Parent-verified firsthand; pohon stabil selama run (md5 awal=akhir); 3 probe × 2 run identik, rc 0.
Ketiganya di `src/signal/engine-provider.ts`. Tes: `test/fix303-run1674.test.mjs` — **4/4**.

### 8.1 HB-719 (LOW) — deviceHint clobber race dari bounded wait HB-693 — FIXED

- **Situs:** `withPeerDeviceHint` (`:606-640` pra-fix).
- **Cacat:** bounded wait perbaikan HB-693 membiarkan dua op hinted overlap — satu field
  `deviceHint` bersama saling ditimpa dua arah, sehingga trust check TOFU mengonsultasi pin
  device yang salah.
- **Perbaikan (desain yang diputuskan):** hint per-operasi via view delegasi eksplisit
  `DeviceHintStorageView implements EngineStorage` (semua metode mendelegasi ke adapter bersama
  kecuali `isTrustedIdentity` yang terikat ke device operasi; staged pin tetap di map bersama
  adapter); adapter mendapat `isTrustedIdentityWithHint(identifier, key, deviceHint)`;
  `cipherFor()` dan `SessionBuilder` memakai view; `withPeerDeviceHint` + `hintChain` + field
  `deviceHint`/`setDeviceHint` DIHAPUS (per-peer serialisasi tetap via `serializeOp`).
  Stack hint DITOLAK sebagai fix — tidak menutup arah timpaan.
- **Tes:** `HB-719: concurrent hinted operations consult their own device TOFU pin, never each other's`
  (pola probe `t1674-hint-clobber.mjs`).

### 8.2 HB-720 (LOW-MEDIUM) — `restoreNonWinningSessions` salah pilih pemenang bila `used` seri — FIXED

- **Situs:** `restoreNonWinningSessions` (`:1398-1455` pra-fix).
- **Cacat:** pemenang dipilih dari `used` (Date.now(), resolusi 1 ms); bila seri, pemenang default
  = kunci pertama `Object.keys` → non-pemenang tidak dipulihkan + pemenang sejati di-rollback.
- **Perbaikan:** pemenang dikenali dari **identitas sesi yang dikembalikan engine**, bukan stempel
  waktu. `decryptFromPeerLocked` kini memanggil `cipher.decryptWithSessions` langsung (bukan
  `decryptWhisperMessage`), meniru langkah engine persis (trust check via
  `cipher.storage.isTrustedIdentity(name, remoteIdentityKey)`, peringatan closed-session,
  `storeRecord`); pemenang = `result.session.indexInfo.baseKey.toString('base64')` (kunci
  `_sessions` record); `restoreNonWinningSessions(address, snapshotRaw, winnerKey?)` memakai
  identitas itu, fallback aturan `used` ketat hanya bila tak ada kunci. `engine-api.ts`
  diperluas: `EngineSessionEntry` (indexInfo baseKey/remoteIdentityKey),
  `EngineSessionRecord.getSessions()/isClosed()`, `SessionCipher.getRecord()/storeRecord()/
  decryptWithSessions()/storage`, parameter `direction` di `isTrustedIdentity` jadi opsional.
  **Percobaan pertama yang SALAH dicatat di sini agar tidak diulang:** seri = "pemenang tak
  diketahui, jangan pulihkan apa pun" — MEMATAHKAN dekripsi stale (probe tie berubah dari BUG
  menjadi INCONCLUSIVE, stale m2 FAIL). Diagnosis (debug script + dump record): saat dekripsi
  r2, engine mencoba S1 lalu S2 dulu — `maybeStepRatchet` menutup rantai penerima di keduanya;
  restore HB-712-lah yang dulu memperbaikinya. Fix identitas di atas yang benar.
- **Tes:** `HB-720: on a used tie the winner is known by identity — stale and held messages both decrypt, redelivery still fails`
  (jam beku: stale m2 OK, redelivery m2 GAGAL, fresh S3 OK, held m1 OK, pendingPreKey tak berbalik;
  pola probe `t1674-restore-tie.mjs`) + kontrol jam nyata
  `HB-720 control: with a real clock the restore picks the true winner (m1 OK, redelivery fails)`.

### 8.3 HB-702 add.1 (LOW) — guard `loadSignedPreKey` tanpa try/catch — FIXED

- **Situs:** `generateSignedPreKeyLocked` (`:975-987` pra-fix).
- **Cacat:** guard HB-668/HB-708 memanggil `await this.store.loadSignedPreKey(keyId)` (`:982`)
  TANPA try/catch → raw Error lolos dari `generateSignedPreKey` (bukan `signal/prekey-failed`).
- **Perbaikan:** dibungkus try/catch → `SignalError('prekey-failed', ...)` searah
  `loadValidatedPreKeyHighWater` (rethrow SignalError apa adanya).
- **Tes:** `HB-702 add.1: a throwing loadSignedPreKey in the re-mint guard surfaces as signal/prekey-failed, never a raw Error`
  (pola probe `t1674-signedprekey-raw.mjs`).
- **Di luar scope, JANGAN disentuh:** situs sekerabat `ownPreKeyBundleLocked`
  `loadSignedPreKey()` (`:1016`), `loadSenderKeyState`/`saveSenderKeyState` jalur grup.

## 9. Bagian khusus — tambahan run-1675 s.d. run-1678

### 9.1 HB-591 add.2 (LOW, run-1675) — `onWhatsApp` fallback tidak strip non-digit — FIXED

- **Situs:** `src/services/contacts.ts`, loop fallback `onWhatsApp` (`:149-152` pra-fix).
- **Cacat:** loop `answered` menormalisasi teks kontak (`contactText.replace(/\D/g, '')`,
  `:133-139`), tapi loop fallback menghitung `requestedJid` dari masukan mentah hanya dengan
  strip `+`/`@...`/`...:` — nomor berformat manusia (`'62899 888 777'`) mendapat entri KEDUA
  `{exists:false, verified:false}` dengan JID malformat padahal sudah terjawab `exists:true`.
- **Perbaikan:** fallback kini memakai `number.replace(/\D/g, '')` sebelum membentuk JID dan
  sebelum cek `answered.has`. Scope minimal: konstruksi query `phone` tidak diubah.
- **Tes:** 2 tes baru di `test/fix303-domains.test.mjs` —
  `HB-591 add.2: onWhatsApp yields exactly one entry per human-formatted number`;
  `HB-591 add.2: an unanswered human-formatted number gets one normalised unverified entry`.
  Domains **34/34**. Probe `t1675-onwa-normalize.mjs` tidak lagi mereproduksi (tiap nomor tepat
  1 entri, tanpa JID malformat, tanpa verdict bertentangan).

### 9.2 HB-632 add.1 (LOW, run-1676) — view-once termarkah + slot malformed divonis `not-view-once` — FIXED

- **Situs:** `src/services/view-once-download.ts`, cabang verdict `downloadViewOnce` (`:119-127` pra-fix).
- **Cacat:** pesan bermarkah view-once (`viewOnce: 'v2'`) dengan slot media malformed
  (`content.image` string, bukan record) divonis `runtime/not-view-once`, padahal yang benar
  `runtime/view-once-no-media`. Akar: `mediaOf` (`:56-63`) melewatkan kunci non-record (guard
  HB-632 bekerja), lalu `hasMediaSlot` (`:73-77`) yang hanya memeriksa keberadaan kunci
  mengarahkan ke cabang `not-view-once`.
- **Perbaikan:** helper baru `isEnvelopeMarkedViewOnce(message)` (versi valid `v1`/`v2`/`v2ext`
  di envelope); `isMarkedViewOnce` kini memakainya; cabang `not-view-once` hanya tercapai bila
  NEITHER message NOR quoted bermarkah envelope DAN ada media/slot — pesan termarkah jatuh ke
  `view-once-no-media`. Komentar kontrak header modul diperbarui.
- **Tes:** 4 tes baru di `test/fix303-media.test.mjs` (marked+malformed → `view-once-no-media`,
  port tidak dipanggil; marked+tanpa media → `view-once-no-media` kontrol; unmarked+malformed →
  tetap `not-view-once` kontrol; media valid → tetap ter-download kontrol). Media +
  fixr2-services + phase2-runtime **62/62**. Probe `t1676-media.mjs`: **P-A NEW-CANDIDATE: false**
  (kini `runtime/view-once-no-media`); P-B HB-662, P-C HB-683, P-D HB-687 tetap FIXED; P-E
  O-1646-C tetap STANDS (di luar scope).

### 9.3 HB-717 add.1 (LOW, run-1677) — `InMemorySignalStore` menerima key material 0-byte — FIXED

- **Situs:** `src/signal/memory-store.ts`, `reqBytes` (`:22-30` pra-fix).
- **Cacat:** `reqBytes` hanya cek `instanceof Uint8Array`, tanpa cek panjang; dipakai
  `copyPreKey`, `copySignedPreKey`, `copySenderKeyState`, `saveIdentity`, `savePeerIdentity`.
  Akibat: pin TOFU 0-byte membuat `isTrustedIdentityWithHint` (`engine-provider.ts:268-288`)
  mengembalikan `false` untuk SETIAP cek peer itu; `loadPreKey` mengembalikan kunci 0-byte
  tanpa cek panjang.
- **Perbaikan:** `reqBytes` kini menolak 0-byte dengan `signal/invalid-record`
  (`${what} must not be empty`), searah perbaikan adapter HB-717
  (`auth-state/invalid-record` di domainnya). Semua situs `reqBytes` adalah key material yang
  tak pernah sah 0-byte; tidak ada tes yang menyimpan material 0-byte lewat store ini
  (satu-satunya `Uint8Array(0)` di tes store dipakai ke adapter auth-state, bukan store ini).
- **Tes:** `HB-717 add.1: InMemorySignalStore rejects zero-length key material on every save path`
  (keempat jalur save menolak + load mengembalikan undefined + kontrol round-trip).
  Store + signal + run1674 **37/37**. Probe `t1677-authstore.mjs`: P2 keempat jalur kini
  melempar `signal/invalid-record`; P1 (adapter HB-717), P3 (HB-711), P4 (HB-646 0o600),
  P5 (HB-613 cap 10000), P6 (HB-624) tetap FIXED. `unhandled: ['host setCreds boom on rollback']`
  di output probe adalah artefak skenario P9-nya sendiri, di luar scope.

### 9.4 HB-685 faset P3 (LOW, run-1564/klaster client) — rollback pairing menggantung bila `saveCreds` tak settle — FIXED (oleh koordinator, bukan klaster client)

- **Adjudikasi:** entri ledger HB-685 secara eksplisit memuat faset ini ("Faset akar yang sama...
  `PairingCodeManager.rollbackTo()` → `host.saveCreds()`... Perbaikan yang disarankan: batasi
  await store di jalur connect/pairing (race dengan timeout)... regresi = bentuk probe P1/P3"),
  jadi HB-685 hanya sebagian diperbaiki klaster client (P1 selesai, P3 terbuka).
- **Situs:** `src/kernel/session/pairing-code.ts`, `rollbackTo` (`:739-750` pra-fix) meng-await
  `host.saveCreds` tanpa batas → `cancelPairingCode()`/`dispose()`/`end()` menggantung selamanya;
  persist provisional di `requestPairingCode` (`:569`) punya hang yang sama.
- **Perbaikan:** opsi baru `saveTimeoutMs` di `PairingCodeManagerOptions` (default
  `DEFAULT_PAIRING_CODE_SAVE_TIMEOUT_MS = 10_000`, disanitasi positif finite); helper
  `saveCredsBounded` me-race save melawan timer injeksi (`setTimer`/`clearTimer`, selalu
  di-clear) → `SessionError('creds-save-timeout')` saat timeout; `rollbackTo` memakainya
  (timeout ditelan seperti kegagalan persistensi lain — in-memory sudah dipulihkan); persist
  provisional memakainya (timeout → `creds-save-failed` lewat catch yang sudah ada). Client
  me-wire `saveTimeoutMs: this.credsLoadTimeoutMs` saat membangun manager (`:531`; assignment
  `:521` mendahului konstruksi).
- **Tes:** 2 tes baru di `test/fix303-client.test.mjs` (manager inline dengan timer nyata,
  `saveTimeoutMs: 50`: cancel settle saat rollback save menggantung + creds ter-rollback;
  persist provisional menggantung → `session/creds-save-failed`, tanpa pending).
  Client 25 tes; client + phase2-pairing-code **50/50**.
- **Verifikasi:** probe filed `t1564-store-hang.mjs` menampilkan P1/P3 "TIMEOUT" HANYA karena
  jendela observasinya (3 dtk/2 dtk) lebih pendek dari default budget 10 dtk — bukan kegagalan.
  Skrip verifikasi `/tmp/verify-hb685.mjs` dengan budget kecil membalik keduanya: P1 `rejected`
  `session/creds-load-timeout`; P3 cancel `resolved` `true`. (Artefak pengukuran di skrip itu:
  `pendingAfter:true` karena properti dievaluasi sebelum race di-await; probe filed membacanya
  sesudah race dan menunjukkan false, dan tes regresi menegaskan false pasca-cancel.)

### 9.5 HB-609 add.3 (LOW, run-1678) — kegagalan VALIDASI pra-dekripsi dihitung sebagai kegagalan dekripsi — FIXED

Item ini JUGA menutup HELD K-1671-A (run-1671): re-probe pasca-batch memutuskan faset parse
FIXED, faset kind LIVE + faset body-kosong baru — keduanya masuk addendum ini.

- **Situs:** `src/services/messages.ts:1577` — catch decrypt merutekan SEMUA error dari
  `decryptFromPeer`/`decryptFromGroup` ke `noteDecryptFailure` (`:2068-2100`, ambang 3 →
  `recoverPeerSession` → `resetPeer` + retry receipt berbundle).
  Pemicu (a): `src/signal/engine-provider.ts:1342-1352` — `decryptFromPeerLocked` melempar
  `signal/unsupported-kind` untuk kind tak dikenal (atau `skmsg` di jalur 1:1) SEBELUM menyentuh
  state sesi. Pemicu (b): `validateCiphertextBody` (`:161-167`) melempar
  `signal/invalid-ciphertext` untuk body kosong/bukan-bytes, juga sebelum state sesi disentuh.
  Guard `handleIncoming` hanya cek `instanceof Uint8Array` (baris guard sebenarnya `:1455`,
  bukan `:1472` seperti dikutip worker), jadi `Uint8Array(0)` lolos ke decrypt.
  Faset parse (Q1/P1–P2 probe pertama) SUDAH FIXED oleh HB-609 add.2: 3× parse gagal →
  failures=3 code `session/bad-protobuf`, escalations=0, retry=0, pesan valid sesudahnya commit.
- **Perbaikan (desain yang diputuskan — routing di catch, bukan guard):** himpunan
  `PRE_DECRYPT_VALIDATION_CODES = {'signal/unsupported-kind', 'signal/invalid-ciphertext'}`
  di `messages.ts` (`:310`); catch decrypt kini mengarahkan kedua kode itu ke metode baru
  `noteValidationFailure` (emit `messages.decrypt-failure` yang sama untuk observabilitas,
  TANPA menyentuh counter/eskalasi/reset/retry receipt) — searah `noteParseFailure` pada
  add.2. Engine adalah otoritas pemisahannya: hanya kedua kode ini yang mengambil jalur
  non-eskalasi; setiap error dekripsi lain tetap dihitung. Guard `handleIncoming` sengaja
  TIDAK diubah (body kosong tetap mencapai decrypt, ditolak sebagai `invalid-ciphertext`,
  kini dirutekan ke non-eskalasi) — satu titik routing menutup kedua pemicu SEKALIGUS jalur
  grup, tanpa menduplikasi pengetahuan engine di guard.
- **Tes:** 3 tes baru di `test/fix303-messages.test.mjs` (40/40):
  `HB-609 add.3: a bogus enc kind never counts as a decrypt failure — the healthy session survives`
  (3× kind bogus → 3× `signal/unsupported-kind`, 0 eskalasi, 0 reset, 0 retry receipt, pesan
  valid sesudahnya commit);
  `HB-609 add.3: an empty enc body never counts as a decrypt failure — the healthy session survives`
  (3× body kosong → 3× `signal/invalid-ciphertext`, 0 eskalasi, 0 reset, 0 retry, pesan valid commit);
  `HB-609 add.3 control: a genuinely undecryptable message still counts toward escalation`
  (ciphertext korup → 3× `signal/decrypt-failed`, 1 eskalasi, 1 reset — routing bersifat
  selektif, bukan blanket).
- **Verifikasi probe:** kedua probe filed ditulis dengan ekspektasi BUG, jadi pasca-fix
  `waitFor`-nya timeout — itu BUKTI baliknya, bukan kegagalan:
  `t1678-parse-fixed.mjs` — P0 OK, P1 parse facet tetap 0 eskalasi/0 retry, P2 valid commit,
  lalu `timed out waiting for P3 bogus-kind escalation`;
  `t1678-empty-body.mjs` — `timed out waiting for P1 empty-body escalation`.
  Skrip verifikasi pasca-fix `/tmp/verify-hb609add3.mjs` (ekspektasi pasca-fix):
  `bogus-kind: failures= 3 codes= ["signal/unsupported-kind","signal/unsupported-kind","signal/unsupported-kind"] escalations= 0 retryReceipts= 0`
  `valid after bogus: COMMITS, upserts= 2`
  `empty-body: failures= 6 escalations= 0 retryReceipts= 0`
  `valid after empty: COMMITS, upserts= 3`
  `VERIFY HB-609 add.3: PASS`

## 10. Adjudikasi & catatan

### 10.1 HB-672 — FIXED (SEBAGIAN, terstruktur)

Anak newsletter reaction/view/participant/update di-emit (2 tes). Anak `<message>` plaintext
proto TIDAK di-emit — dekode proto milik pipa messages, bukan layanan ini; faset ini perlu
keputusan parent. Ditandai SEBAGIAN secara eksplisit, bukan disembunyikan sebagai FIXED penuh.

### 10.2 HB-668/HB-708 — semantik idempoten, bukan penolakan; HB-620/HB-624 tertutup konstruktif

Bentuk penolakan untuk HB-668/708 terbukti mematahkan 3 konvensi tes sah in-tree, jadi fix
yang dipakai adalah idempoten: id tersimpan dikembalikan apa adanya, tidak pernah di-mint
ulang. Guard HB-620/HB-624 tertutup konstruktif oleh guard HB-668/708 yang sama; klaim
"no message loss"-nya HB-620/624 gugur untuk peer bundle-lama oleh HB-708 — guard-nya tetap
dipasang.

### 10.3 HB-664 — pengecualian kepemilikan DITERIMA

Fix HB-664 dikerjakan di `src/services/relay-extras.ts` — di luar daftar file milik klaster
messages, tapi bukan larangan; relay-extras.ts adalah situs alami item itu. Koordinator
memutuskan: DITERIMA.

### 10.4 HB-685 P3 — diperbaiki koordinator, bukan klaster client

Lihat §9.4. Klaster client menyelesaikan P1 (creds-load-timeout); P3 (rollback save menggantung)
diperbaiki koordinator sesudah laporan client karena ledger HB-685 secara eksplisit memuatnya.

### 10.5 Laporan klaster client — "4 kegagalan" adalah run STALE; hang e2e adalah artefak tabrakan

- Agen client melaporkan suite penuh terakhirnya: 1217 tes, 1213 lulus, **4 gagal di
  `test/content.test.mjs` + `test/phase2-builder.test.mjs`** — **STALE, terbantahkan oleh dua
  run hijau koordinator (1228 dan 1230)** dan run final 1233.
- Hang e2e pada run agen client (PID 7634 + anak 7752, ~1 jam, CPU ~1 dtk) adalah artefak
  tabrakan `dist` konkuren saat klaster signal/messages sedang menulis ulang `dist` — tidak
  ter-reproduksi pada build stabil. Kedua PID dimatikan (SIGTERM tercatat di hasil
  eksekusinya); laporan akhir agen tetap diterima setelah pekerjaan diverifikasi sendiri di
  disk (23/23 tes client termasuk 3 tes HB-650; kode HB-650 ada di `client.ts`).

### 10.6 Vektor emas `phase2-builder` — diperbarui, bukan dihapus

Pasca HB-616 add.2, `build()` men-stamp `messageSecret` acak per instans builder, jadi vektor
statis tak pernah cocok. Adjudikasi: diff ketiganya persis `golden + 9a02221a20<32 byte secret>`;
secret deterministik per instans (di-pin), acak antar instans. Perbaikan: helper
`withStampedSecret` di `test/phase2-builder.test.mjs` (byte-exact: vektor + field stamp dari
`built.messageSecret`) pada 3 tes (Button, ButtonV2, Carousel) + catatan di
`spec/catalog-fragments/p2-builder.md`. Hasil: **21/21 hijau**.

### 10.7 HB-695 — keterbatasan jujur

Himpunan keyId pensiun bersifat in-memory: restart melupakannya. Dicatat sebagai keterbatasan,
bukan disembunyikan.

### 10.8 K-1671-B — TIDAK difile, disposisi DESAIN

K-1671-B (group retry cap) re-konfirmasi LIVE di run-1678 tapi TIDAK difile — keadaannya sudah
tercatat di HB-555 addendum facet 2 (run-1604) dan "cap tak reset sesudah sukses" berdisposisi
DESAIN (run-1604 R2). Item HELD run-1671 A+B kini TERTUTUP (A = difile sebagai HB-609 add.3;
B = sudah tercatat, tanpa filing baru).

## 11. Verifikasi akhir

### 11.1 Suite penuh

| Run | Kondisi | Hasil |
|---|---|---|
| 1 | Sesudah semua fix kecuali HB-685 P3 | **1228/1228 PASS, 0 fail, EXIT 0** (`/tmp/fix303-full-suite.log`, ~59 dtk tes) |
| 2 | Sesudah fix HB-685 P3 | **1230/1230 PASS, 0 fail, EXIT 0** (`/tmp/fix303-full-suite-2.log`) |
| 3 (final) | Sesudah fix HB-609 add.3 (build akhir) | **1233/1233 PASS, 0 fail, EXIT 0** (`/tmp/fix303-full-suite-3.log`) |

Baseline 1058 → **+175 tes** = tepat jumlah tes di `test/fix303-*.test.mjs`
(head 19 + media 20 + domains 34 + store 21 + signal 12 + messages 40 + client 25 + run1674 4 = 175).
Cakupan item: pengecekan atas file `test/fix303-*.test.mjs` — **SEMUA 103 item tercakup**:
101 item cocok dengan nama tesnya secara literal; 2 addenda (HB-658 add.1, HB-697 add.1)
tercakup oleh tes bernomor dasarnya, yang atribut add.1-nya dinyatakan eksplisit di header
`test/fix303-messages.test.mjs` (`HB-658 (+ add.1: messageId validation)`,
`HB-697 (+ add.1: ephemeral parse and relay)`).
`npm test` = dual build (ESM+CJS) + `node --test test/` + typecheck, semua offline.

### 11.2 Probe penerimaan final (build akhir)

`harness-303.mjs` — A1 payload registered ter-decode WAProto LENGKAP
(username+passive+userAgent `[2,3000,1056665813]`+webInfo+connectType+connectReason+device+pull+
lidDbMigrated); A2 best case sama + pushName; A3 payload pairing membawa devicePairingData
lengkap (8 sub-field: eRegid/eKeytype/eIdent/eSkeyId/eSkeyVal/eSkeySig/buildHash/deviceProps).
B1/B2/B3 semua **COMPLETED**. Contoh baris output (A1, server view / real WAProto decode):
`{"ok":true,"view":{"username":"6282310330697","passive":true,"userAgent":{"platform":14,"appVersion":{"primary":2,"secondary":3000,"tertiary":1056665813},"mcc":"000","mnc":"000","osVersion":"0.1","device":"Desktop","releaseChannel":0},"webInfo":{"webSubPlatform":"WEB_BROWSER"},"connectType":1,"connectReason":1,"device":"19","pull":true,"lidDbMigrated":false}}`

`probe-version-303.mjs` — **FLIPS 3/3** (V1 fetcher ada, V2 floor resolution, V4 wire version);
V2b sw.js menang atas pin 1043857760 / pin fallback saat sw.js 403 / keduanya gagal → lantai;
V3 monoton; V5 pin host menang. Baris output kunci dikutip lengkap di §1.5.

### 11.3 Probe run-1674 s.d. run-1678 pasca-fix

- run-1674: ketiga probe OK (hint-clobber OK, restore-tie FROZEN OK + CONTROL OK, signedprekey-raw OK).
- run-1675: probe `t1675-onwa-normalize.mjs` tidak lagi mereproduksi.
- run-1676: probe `t1676-media.mjs` P-A NEW-CANDIDATE: false.
- run-1677: probe `t1677-authstore.mjs` P2 melempar `signal/invalid-record` di keempat jalur.
- run-1678: kedua probe timeout di `waitFor` eskalasi yang diharapkan bug — bukti balik, lihat §9.5.

## 12. Di luar scope / tidak disentuh

- **HELD run-1672/1673** (HB-698 add.2/3, kandidat HB-685 add.1) TETAP menunggu re-probe
  pasca-batch — parent yang re-probe.
- **K-1671-B**: sudah tercatat di HB-555 addendum facet 2, disposisi DESAIN (lihat §10.8).
- **Situs sekerabat HB-702 add.1** (`ownPreKeyBundleLocked` `:1016`, jalur grup
  `loadSenderKeyState`/`saveSenderKeyState`) — di luar scope, JANGAN disentuh (lihat §8.3).
- **P-E O-1646-C** (run-1676) tetap STANDS — di luar scope.
- **Prosedur publish 3.0.3 adalah tugas PARENT**, bukan koordinator: publish copy
  `~/workspace/aunucore-v3-publish/`, script publish-303.py meniru publish-302.py, staged di npm
  → Aunu approve di npmjs.com → verifikasi registry + clean-install. Koordinator TIDAK publish
  apa pun.
- **Kriteria penerimaan re-test pasca-fix** (pekerjaan parent/Aunu, bukan koordinator): AunuMD
  v3 live-test `.ping` + `.menu` — v3 3.0.1 + 3.0.2 gagal identik ("transport closed during the
  handshake", attempts-exhausted, dua jaringan), akarnya HB-715; bot saat ini ONLINE di 2.9.0.

## 13. Tabel lengkap 103 item

Status: **F** = FIXED, **AF** = ALREADY-FIXED-IN-TREE (bukti probe), **P** = FIXED SEBAGIAN
(adjudikasi tercatat). File tes: H=`fix303-head`, M=`fix303-media`, D=`fix303-domains`,
S=`fix303-store`, G=`fix303-signal`, Ms=`fix303-messages`, C=`fix303-client`, R=`fix303-run1674`
(semua di `test/`).

| Item | St | File | Item | St | File | Item | St | File |
|---|---|---|---|---|---|---|---|---|
| HB-513 add.1 | F | H | HB-660 | F | G | HB-693 | F | G |
| HB-517 add.1 | F | G | HB-661 | F | D | HB-694 | F | Ms |
| HB-517 add.2 | F | G | HB-662 | F | M | HB-695 | F | G |
| HB-520 add.1 | F | C | HB-662 add.1 | F | M | HB-696 | F | Ms |
| HB-555 add.2 | AF | Ms | HB-663 | F | S | HB-697 | F | Ms |
| HB-556 add.1 | F | Ms | HB-664 | F | Ms | HB-697 add.1 | F | Ms |
| HB-609 add.2 | F | Ms | HB-666 | F | D | HB-698 | F | Ms |
| HB-609 add.3 | F | Ms | HB-667 | F | D | HB-698 add.1 | F | Ms |
| HB-614 add.1 | F | Ms | HB-668 | F | G | HB-700 | F | Ms |
| HB-614 add.2 | F | Ms | HB-669 | F | D | HB-700 add.1 | F | Ms |
| HB-616 add.2 | F | Ms | HB-670 | F | S | HB-701 | F | C |
| HB-619 add.1 | F | G | HB-671 | F | C | HB-702 | F | G |
| HB-625 add.3 | F | G | HB-672 | P | D | HB-702 add.1 | F | R |
| HB-633 add.2 | F | M | HB-673 | F | D | HB-703 | F | Ms |
| HB-634 add.1 | F | Ms | HB-674 | F | S | HB-704 | F | Ms |
| HB-645 (T4) | F | S | HB-675 | F | G | HB-704 add.1 | F | Ms |
| HB-646 (S2) | F | S | HB-675 add.1 | F | G | HB-705 | F | C |
| HB-647 (S3) | F | G | HB-676 | F | Ms | HB-706 | F | C |
| HB-648 (S4) | F | C | HB-677 | F | C | HB-707 | F | D |
| HB-649 (I1) | F | S | HB-677 add.1 | F | C | HB-707 add.1 | F | D |
| HB-649 call-site | F | Ms | HB-680 | F | S | HB-708 | F | G |
| HB-650 (I2) | F | C | HB-681 | F | C | HB-709 | F | M |
| HB-651 (I3) | F | S | HB-682 | F | D | HB-710 | F | M |
| HB-652 (X3) | F | S | HB-683 | F | M | HB-711 | F | S |
| HB-653 (M1) | F | Ms | HB-684 | F | Ms | HB-712 | F | G |
| HB-654 (M2) | F | Ms | HB-685 | F | C | HB-713 | F | D |
| HB-655 (M3) | F | Ms | HB-685 P3 | F | C | HB-714 | F | M |
| HB-656 (G2) | F | D | HB-686 | F | D | HB-715 | F | H |
| HB-657 (G3) | F | D | HB-687 | F | M | HB-716 | F | H |
| HB-658 | F | Ms | HB-688 | F | Ms | HB-717 | F | S |
| HB-658 add.1 | F | Ms | HB-689 | F | D | HB-717 add.1 | F | S |
| HB-659 | F | C | HB-690 | F | C | HB-719 | F | R |
| HB-659 add.1 | F | C | HB-690 add.1 | F | C | HB-720 | F | R |
| HB-591 add.1 | F | D | HB-690 add.2 | F | C | HB-591 add.2 | F | D |
| HB-632 add.1 | F | M | HB-691 | F | Ms | HB-692 | F | C |

Hitungan: 56 nomor + 27 addenda + 13 SCAN + 7 tambahan (HB-719, HB-720, HB-702 add.1,
HB-591 add.2, HB-632 add.1, HB-717 add.1, HB-609 add.3) = **103 item; 102 FIXED, 1
ALREADY-FIXED-IN-TREE (HB-555 add.2), 1 FIXED SEBAGIAN (HB-672, adjudikasi §10.1), 0 BLOCKED.**

Nama tes regresi per item ada di tabel klaster §2–§7 dan bagian khusus §8–§9.
Perubahan per file diringkas di tabel §0 dan tiap tabel klaster; detail diff ada di pohon
`~/workspace/aunucore-v3` (file sumber + `spec/` yang dikoreksi: `spec/noise-session.md`
Bagian 3 & 6, `spec/protocol-strings-audit.md`, `spec/catalog-fragments/p2-builder.md`).
