# Laporan Sesi Massive Update — aunucore-v3 (28 November 2026)

Perintah: "lanjutkan update, dan lakukan massive fix bug dan massive
features". Baseline masuk: sesi follow-up selesai, suite **293/293**.
Sesi ini: hunt super-deep atas seluruh `src/` + perbaikan semua temuan
terverifikasi, delapan fitur Bagian 2, plus enam item tambahan yang
mendarat dari heartbeat selama sesi berjalan (facet HB-530, facet
HB-533 + lipatan `secureMetaServiceLabel`, facet HB-526, HB-537,
addendum HB-528, keputusan observasi eviksi run-1441). Sebelas worker
paralel per wilayah kepemilikan berkas; integrasi + gerbang akhir oleh
koordinator.

**Hasil akhir: `npm run build` 0 error; `npm test` 399/399 PASS
(293 + 106 tes baru) + cek resolusi tipe lulus; suite berjalan sampai
selesai (tidak menggantung). Nama paket + versi tidak diubah
(`aunucore-v3` / `0.0.0-local.0`) — dipasang job publish terpisah.**

---

## 1. Hunt Bagian 1 — kandidat, yang terbukti, yang gugur

±50 kandidat kernel + audit penuh per lapisan (signal/store/bus,
services, client). Setiap temuan di bawah dibuktikan dengan probe
offline terhadap rig atau penalaran kode kedap, dan setiap fix punya
tes regresi yang **dibuktikan GAGAL tanpa fix** (revert sementara per
berkas oleh worker pemilik, lalu dipulihkan).

### Kernel — 4 keluarga fix, 11 situs guard, 15 tes (`test/massive-kernel.test.mjs`)

- **F1** Encoder codec rekursi tanpa cap kedalaman: pohon 100k →
  RangeError mentah; pohon 600 tingkat ter-encode tetapi ditolak
  decoder sendiri. Fix: cap kedalaman di `src/kernel/codec/encode.ts`
  → `codec/depth-exceeded`.
- **F2** TypeError mentah di `MemoryCredsStore.save` /
  `snapshotCredentials`; `advSecretKey` string diam-diam menjadi byte
  UTF-8. Fix: guard di `src/kernel/session/creds.ts` →
  `session/bad-credentials`.
- **F3** Proto input non-bytes → TypeError mentah; presisi varint
  hilang diam-diam (`Number(bigint)` > MAX_SAFE_INTEGER; sisi reader
  dari kelas HB-513). Fix: guard di `src/kernel/session/proto.ts` →
  `session/bad-protobuf`, `session/bad-certificate`,
  `session/bad-client-payload`.
- **F4** Noise: `buildStreamIntro` dengan routing info > 0xffffff
  menulis panjang terdeklarasi 1 sambil menulis 16,7 MB (kepala aliran
  korup); `FrameReassembler.push(null)` TypeError, `push('abc')` /
  `push(42)` diam-diam diterima nol byte; `verifyCertChain` bentuk
  rusak TypeError. Fix: guard di `src/kernel/session/noise.ts` →
  `session/bad-routing-info`, `session/bad-frame`,
  `session/bad-certificate`.
- **F5 GUGUR dengan jujur:** guard attempts-exhausted PairingMachine
  diterapkan + terbukti, lalu **direvert penuh** karena melanggar
  kontrak ter-pin `test/client.test.mjs:263,284` (mesin caller-driven
  by design). `pairing.ts` dikembalikan persis.

### Signal / store / bus — 6 fix, 8 tes (`test/massive-signal.test.mjs`)

1. **KRITIS** Race `encryptForGroup`: dua ciphertext di bawah SATU
   message key (iteration 0 ganda). Fix: serialisasi `serializeOp`
   (rantai promise per kunci) di `src/signal/engine-provider.ts`.
2. Race `decryptFromGroup`: rollback menghidupkan kembali message key
   terpakai → **replay diterima**. Fix: serialisasi yang sama.
3. State sender-key korup → TypeError mentah. Fix:
   `assertSenderKeyState` → `signal/corrupt-sender-key-state` di 4
   titik muat grup.
4. Material identitas korup diterima diam-diam. Fix:
   `assertStoredIdentity` / `assertStoredRegistrationId` →
   `signal/corrupt-identity`; `ownPreKeyBundle` memvalidasi SPK
   tersimpan (`signal/corrupt-signed-pre-key`).
5. Cap peta sesi memory-store 1.000 vs spec 2.000 →
   `MAX_SESSIONS = 2_000` (`src/signal/memory-store.ts`).
6. Handler bus tetap jalan sesudah `dispose()` di tengah emit → loop
   emit memeriksa `this.disposed` (`src/bus/bus.ts`).

### Services — 6 fix, 9 tes (`test/massive-services.test.mjs`)

1. **HB-530 ADDENDUM** (item tambahan, run-1440): timeout media hanya
   menutup time-to-headers; baca body (upload `response.json()`,
   download `readBoundedBody`) tanpa timer → gantung selamanya. Fix:
   `fetchWithTimeout` mengembalikan `{ response, signal, finish }`,
   timer tetap armed sampai body selesai, abort fase-body →
   `service/media-timeout`. Tes: 3 headers-then-stall + 1 kontrol
   (bukti pra-fix: run tes menggantung ±40 dtk).
2. `poll.ts`: array `voters` tak terbatas (10.050 vs cap 10.000) →
   eviksi voter tertua selaras map.
3. Kirim-ulang retry receipt 1:1 melompati lock per-chat (Invarian C
   §6) → kini lewat `send()`.
4. Anak `null` di content stanza → TypeError mentah tertelan diam-diam
   → guard + event terstruktur `messages/no-enc-node`.
5. `start()` sesudah `dispose()` tak mereset latch `disposed` →
   restart host membunuh kirim permanen. Fix: `start()` mereset latch.
6. `downloadMedia` dengan mediaType tak dikenal fetch dulu baru gagal
   MAC → validasi `HKDF_INFO` sebelum fetch
   (`service/invalid-request`) + guard null request/options.

### Client — 6 fix, 7 tes (`test/massive-client.test.mjs`)

1. **HB-537** (item tambahan, run-1444): guard `completePairing`
   konkuren dimatikan (`if (false && this.pairingCompletionInFlight)`)
   — dua penyelesaian balapan, kredensial pecundang menang di store,
   event mengumumkan pemenang. Fix: guard dihidupkan; panggilan kedua
   ditolak `session/pairing-in-progress` sebelum menulis apa pun (jadi
   tidak ada yang perlu dipulihkan ke winner). Tes :198 **tidak
   dilemahkan** — strukturnya diperbaiki jadi fail-fast anti-deadlock.
   Koreksi tercatat: klaim run-1441 K-E bahwa faset ini "sudah
   diperbaiki in-tree" adalah SALAH; yang ada hanya tesnya.
2. **HB-528 ADDENDUM** (run-1444): `runPreKeyPass` mengembalikan
   `pass()` langsung tanpa merangkai `preKeyPassChain` → dua rotasi
   konkuren mengunggah keyIds [102, 101] (stale-last); rotasi #2
   menimpa kunci privat S101 sebelum unggahannya mendarat. Fix: pass
   dirangkai lewat rantai yang tak pernah menolak. Tes :278 hijau
   tanpa dilemahkan.
3. `end()` saat `transport.connect()` tertunda → frame handshake
   terkirim sesudah `end()`, `connect()` menggantung sampai timeout.
   Fix: cek `ended` sesudah connect + di `waitForFrame`.
4. `sendNodeTracked` dengan `sendTracked` non-promise → TypeError
   mentah + registrasi `pendingSends` bocor. Fix: validasi thenable →
   `session/send-failed`.
5. `composeClientPayload` dengan opsi/`appVersion` null → TypeError
   mentah. Fix: guard → `session/bad-client-payload-options`.
6. Query dengan id kosong selalu `session/query-timeout` (router hanya
   merutekan id non-kosong). Fix: id kosong → id tergenerasi.

Kandidat gugur (client): buang early-frame >64 (bukan kehilangan
stanza), query pending pada close "expected" (tak terjangkau), rotasi
SPK saat offline (residu HB-528 yang sudah terdokumentasi).

### Item tambahan lintas-run — 9 tes (`test/massive-hb533-addendum.test.mjs`)

- **HB-533 ADDENDUM** (run-1442): kirim-ulang retry receipt 1:1
  menanggalkan envelope view-once + messageSecret + aiLabel. Fix:
  `StoredMessage` mendeklarasikan + menyimpan keempat field envelope;
  commit outbound menyimpan secret yang benar-benar distempel
  (termasuk yang digenerate untuk kind biz-required), commit inbound
  menyimpan dari `ParsedMessage`; `handleRetryReceipt` meneruskan
  keempatnya. Terbukti di rig: stanza kirim-ulang terdekripsi ulang
  dengan ketiga field hadir + secret byte-identik.
- **O1 run-1443 (keputusan parent, dilipat ke HB-533):**
  `secureMetaServiceLabel` juga tertanggal. `ParsedMessage` tidak
  membawanya (keputusan stanza-level), jadi disimpan dari opts saat
  commit sisi-kirim dan diteruskan pada kirim-ulang; kasus uji khusus
  label termasuk di berkas tes yang sama. **Batasan jujur:** commit
  inbound tetap tidak bisa memulihkannya — informasinya tidak ada di
  `ParsedMessage`.
- **HB-526 ADDENDUM** (run-1443): stanza distribusi sender-key grup
  memakai `sendNode` polos — mode gagal async tak pernah muncul,
  anggota ditandai `delivered`, kirim grup berikutnya melewatinya
  selamanya. Fix: helper `sendStanza()` (tracked send bila tersedia)
  dipakai `sendOnce` + `sendDistributionToMember`; rejeksi masuk
  anggaran retry distribusi; anggota tidak ditandai delivered bila
  gagal → kirim berikut memasok ulang. `handleGroupRetryReceipt` ikut
  terlacak lewat fungsi yang sama. Tes mode hilang-diam-diam T1/T2
  persis pola probe run-1443.
- **Observasi eviksi run-1441 — keputusan: DITAMBAH observabilitas**
  (bukan hutang): `InMemorySignalStoreOptions.onEvict` +
  `SignalStoreEviction { kind, key }` (hanya kind + key, tidak pernah
  nilai kunci) + `evictionCounts()` untuk kelima koleksi; hook yang
  melempar ditelan agar save tak pernah rusak. Pemulihan pasca-eviksi
  terverifikasi: sesi tereviksi → `SignalError` terstruktur; bundle
  segar → pkmsg baru yang berhasil didekripsi peer.

### Fix integrasi koordinator — representasi kunci identitas migrasi

Suite gabungan pertama: 398/399 — `migration (b)` gagal
`signal/corrupt-identity`. Akar: dua kontrak representasi yang sah —
creds menormalisasi kunci publik identitas sebagai **32 byte mentah**,
signal store menyimpan **33 byte ber-prefix 0x05** (bentuk yang
dibangkitkan + divalidasi provider). `applyMigration` menyalin bentuk
creds verbatim ke signal store. Fix di `src/migration/convert.ts`:
translasi representasi di batas itu (prefix 0x05 saat seeding signal
store; creds tetap 32 byte). Assertion tes (b) disesuaikan ke bentuk
ber-prefix dan ditambah assertion private-key — diperkuat, bukan
dilemahkan. Sesudah fix: migrasi + signal 35/35, suite penuh 399/399.

---

## 2. Fitur Bagian 2 — status per item

| # | Fitur | Status | Ringkasan |
|---|-------|--------|-----------|
| 1 | Pengkabelan event | **SELESAI dengan hutang** | 39 event ter-audit: 11 sudah hidup, 15 hidup-baru, 13 hutang beralasan; 18 tes |
| 2 | Re-audit unsupported | **SELESAI** | 106 ter-audit → 3 terimplementasi, 103 tetap unsupported beralasan terdokumentasi |
| 3 | Konverter migrasi | **SELESAI** | Konverter + fixture emas + panduan; registered tanpa pairing ulang terbukti |
| 4 | BlackBox | **SELESAI** | Ring buffer bounded + redaksi mutlak + dispose bersih; 9 tes |
| 5 | Prewarm | **SELESAI** | `Client.prewarm()`; jalur cepat terbukti penghitung rig; budget pairing utuh |
| 6 | Direct-chat theme | **HUTANG (putusan final)** | Bentuk wire tak tercatat; alasan lengkap terdokumentasi |
| 7 | ClientPayload | **SELESAI sebagian tercatat; sisa HUTANG** | 6 subfield UserAgent tercatat dilengkapi; `issuerSerial` tetap hutang |
| 8 | Ledger-coverage | **SELESAI (caveat jujur)** | 232/232 basis berjudul berdisposisi; 56,9% substantif; caveat 68 nomor bullet |

**Item 1 — Event.** Service baru `ClientEventBridge`
(`src/services/event-bridge.ts`, dispose mencabut 3 langganan, nol
listener terbukti) menghidupkan `connection.update` + `creds.update`.
Jalur masuk yang ada menghidupkan: `chats.delete`,
`lid-mapping.update` (dari `participant_alt`), `contacts.upsert`,
`messages.delete`, `messages.reaction`, `message-receipt.update`,
`groups.upsert`, `blocklist.set`, `call` (CallsService kini berlangganan
stanza `call`), `newsletter.reaction`, `newsletter.view`,
`newsletter-settings.update`, `newsletter.status` (byte gambar diganti
penanda, tak pernah masuk payload). Diperkuat: `chats.update`,
`groups.update`, `group-participants.update`. **Hutang 13:**
`messaging-history.set` + `messaging-history.status` (tak ada jalur
history-sync nyata; opsi config tak terhubung ke pipa mana pun),
`chats.upsert` (tak ada chat store/fetch tercatat), `contacts.update`
(satu patch SET untuk tambah+ubah — diumumkan sebagai upsert),
`messages.update` (status masuk terpetakan ke
`message-receipt.update`; jalur edit tak tercatat),
`messages.media-update`, `messages.meta-ai` (bentuk tak tercatat),
`labels.edit` + `labels.association` (tak ada method/bentuk label),
`message-capping.update`, `chats.lock` (tak ada field/bentuk
tercatat), `interop` (by-design di luar lapisan sesi),
`session.watchdog` (hutang integrasi: kontrak `Transport` tak punya
permukaan watchdog; satu-satunya watchdog transport — deteksi
peer-mati keepalive — muncul hanya sebagai close biasa, jadi
memancarkan event dari close = mengarang semantik). Event nyata di
luar peta 39 (`messages.retry-not-found`, `messages.dead-letter`, dst.)
tetap di bus pemiliknya; tidak ditambahkan ke `SERVICE_EVENT_NAMES`
karena tes mematok tepat 39 nama.

**Item 2 — Unsupported.** Denominator ter-audit: 106 entri (communities
23, GraphQL 17, interop 25, managed 20, registration 20, Mex 1).
Hasil: **A=3, B=0, C=76, D=27**. Terimplementasi: `isInteropJid` +
`parseInteropJid` (lokal murni, `src/services/interop.ts`) dan
`executeMexQuery` (primitif generik di atas pola `IqClient.queryMex`
yang sudah ada, `src/services/mex-transport.ts`; pemanggil memasok
query id/data path). `getWaMeLink` → C (bentuk URL tak tercatat);
`userCountryCodeGet` → C (tabel MCC tak tercatat). 103 method tetap
`service/unsupported`; pengelompokan akhir + alasan per
keluarga/method kelompok D tertulis di kepala
`src/services/unsupported.ts`. 9 tes
(`test/massive-unsupported.test.mjs`).

**Item 3 — Migrasi.** `src/migration/convert.ts`:
`convertLegacyAuthState(sourceDir)` murni → hasil terstruktur +
laporan per komponen (moved/rejected/lost-accepted); `applyMigration`
ke store v3; error terstruktur `migration/*`. Fixture emas
(`test/fixtures/migration/legacy-auth/` + `expected.json`) + 10 tes:
konversi byte-per-byte + lolos `normalizeCredentials`; state termuat →
klien `registered` di rig **tanpa pairing ulang**; 7 kasus korup
ditolak terstruktur. Panduan Bahasa Indonesia:
`spec/panduan-migrasi.md`. Subpath `./migration` ditambah.

**Item 4 — BlackBox.** `src/diagnostics/blackbox.ts`: ring buffer
bounded (2.000 entri / 32 MiB per `spec/resource-budget.md`), redaksi
mutlak (nilai payload tak pernah disimpan; hanya bentuk/metadata),
`attach` ke TypedBus generik + `attachClientEvents` +
`attachServiceEvents`, `recordStanza` hanya ringkasan, opsi diklem ke
plafon anggaran, dispose → nol listener (terbukti tes). 9 tes
(`test/blackbox.test.mjs`). Ekspor root + subpath `./diagnostics`.

**Item 5 — Prewarm.** `Client.prewarm(): Promise<void>` +
`ClientOptions.prewarmDelayMs` + event klien `prewarm`
(`scheduled|started|ready|failed|cancelled` + reason). Tepat 1
pekerjaan per klien; pekerjaan terjadwal yang digantikan dibatalkan
teramati (`replaced`); `connect()` mengalahkan jadwal
(`superseded-by-connect`); `end()` membatalkan (`client-ended`, timer
dibersihkan). Pekerjaan menjalankan jalur connect biasa yang sama —
mesin pairing + budget percobaan identik (tes kontrol: total percobaan
sampai `failed` deep-equal dengan kontrol). Promise pekerjaan tidak
pernah reject untuk kegagalan percobaan (dilaporkan via event) → tak
ada promise yatim. 9 tes (`test/massive-prewarm.test.mjs`): jalur
cepat dibuktikan penghitung rig (`connectCount === 1`,
`helloCount === 1` sesudah prewarm+connect+kirim pertama), nol
kebocoran timer/listener, urutan transisi pairing deep-equal kontrol.

**Item 6 — Direct-chat theme: TETAP HUTANG, putusan final sesi ini.**
Situs: `setDirectChatWallpaper`, `resetDirectChatWallpaper`,
`setDirectChatColorScheme` di `src/services/chats.ts` →
`service/unsupported`. Fakta yang hilang: tipe + nomor field
protocol-message, struktur payload/enum, semantik konfirmasi server;
`SessionPort` tidak punya relay pesan. Tanpa fakta itu implementasi =
tebakan wire, yang dilarang aturan pohon. Dokumentasi lengkap di
`spec/ledger-coverage.md`.

**Item 7 — ClientPayload.** Audit terhadap spec + inventaris proto
pohon: enam subfield UserAgent yang nomornya tercatat (`mcc`=3,
`mnc`=4, `osVersion`=5, `manufacturer`=6, `device`=7,
`osBuildNumber`=8) dilengkapi ke `ClientPayloadOptions` — hanya
terkirim bila pemanggil menyatakannya, guard tipe → error terstruktur
yang sama. 3 tes (`test/massive-payload.test.mjs`): golden per field
tercatat + round-trip deep-equal. **`issuerSerial` tetap hutang
verifikasi** (nomornya belum terverifikasi terhadap observasi live) —
tidak dikarang; susunan lengkap di luar field tercatat tetap hutang
Fase 2.

**Item 8 — Ledger-coverage.** `spec/ledger-coverage.md` ditulis ulang
berdisposisi penuh: denominator ter-audit **394 judul** (185 nomor +
209 addendum) = **232 nomor basis unik**; sebelum sesi 32/232 basis
berdisposisi (13,8%); sesudah: **232/232 (100%) berdisposisi eksplisit,
394/394 judul tercakup**; terpetakan substantif 132 basis (**56,9%**);
deferred beralasan 100 basis (43,1%, 152 judul). **Caveat jujur:**
terhadap definisi target awal dokumen ("252 terbuka + seluruh riwayat
FIXED") ini BELUM 100% — 68 nomor unik berbentuk bullet di seksi
"Fixed in…" ledger tak berjudul `##` dan belum diberi baris
satu-per-satu; tercatat sebagai hutang rekonsiliasi di dokumen itu.

---

## 3. Hutang jujur yang tersisa

- **Direct-chat theme** (item 6 di atas) — putusan final: hutang.
- **`issuerSerial` + susunan lengkap ClientPayload** — hutang
  verifikasi Fase 2 terhadap bundle ter-pin.
- **13 event hutang** (daftar di item 1), termasuk `session.watchdog`
  (perlu permukaan event watchdog di kontrak `Transport`).
- **Migrasi:** `SignalStore` v3 belum punya slot app-state sync
  key/version (data terkonversi; host menyimpan / memasok ke
  `AppStateKeysProvider`); record sesi berpindah verbatim opak —
  kompatibilitas byte dengan deserializer engine v3 tidak dibuktikan;
  dekode identifier sesi best-effort. Commit inbound tidak bisa
  memulihkan `secureMetaServiceLabel` (tidak ada di `ParsedMessage`).
- **BlackBox:** flush ke sink persisten = integrasi host; estimasi
  byte adalah estimasi bentuk, bukan ukuran serialisasi persis.
- **Signal:** `processGroupDistribution` menerima keyId + signing key
  sama tetapi chainKey berbeda pada iteration ≥ tersimpan lalu menimpa
  rantai — by-design menurut komentar kode; dicatat sebagai hutang
  terdokumentasi (keputusan koordinator), bukan diubah sepihak.
  `ownPreKeyBundle` tanpa rollback bila batch one-time gagal sesudah
  rotasi SPK tersimpan (di bawah bar).
- **Services:** retry grup tetap tanpa lock per-chat grup (distribusi
  idempotent, beralasan); residu HB-526 (konfirmasi tulis transport ≠
  receipt server) tidak berubah; latch pasca-dispose `AppStatePatcher`
  tanpa preseden; loop failover upload bila server merotasi host tiap
  refresh (di bawah bar adjudikasi run-1440).
- **Ledger-coverage:** 68 nomor bullet "Fixed in…" belum berbaris
  satu-per-satu (hutang rekonsiliasi). Lead terbuka yang SENGAJA tidak
  diklaim tertutup sesi ini: **HB-361** (hasil verifikasi tanda tangan
  dibuang — serius; usulan antrean hunt berikutnya), **HB-338**
  (kebocoran sesi ke log; belum ada invarian + tes pin v3), HB-126,
  HB-434.
- Nomor field `issuerSerial` + bentuk wire ack per-pesan tetap hutang
  verifikasi (warisan Fase 2, tidak berubah).

---

## 4. Pengkabelan integrasi + persiapan rilis (koordinator)

- `src/index.ts`: ekspor root BlackBox (`BlackBoxRecorder` + konstanta
  + tipe) dan migrasi (`convertLegacyAuthState`, `applyMigration` +
  tipe); tipe eviksi signal masuk permukaan publik.
- `src/signal/index.ts`: re-export `SignalStoreEviction`,
  `SignalStoreEvictionKind`, `InMemorySignalStoreOptions`.
- `package.json`: subpath `./migration` + `./diagnostics` ditambah;
  bidang `files` sudah ada (dist, LICENSE, NOTICE, README.md). Nama +
  versi **tidak diubah** — nama final adalah keputusan pemilik; job
  publish memasang nama + versi rilis pada waktunya.
- `test/types/consumer.ts`: impor subpath `diagnostics` + `migration`
  ditambah — cek resolusi tipe lulus.
- `README.md`: ditulis ulang dalam Bahasa Inggris, layak halaman npm,
  tanpa nama pihak ketiga.
- `npm pack --dry-run`: **537 berkas, 450,3 kB** — hanya dist +
  LICENSE + NOTICE + README.md + package.json; tanpa berkas
  sampah/evidence/tes.
- Pindai secret atas pohon (private key / pola token umum): **NIHIL**.

## 5. Hasil verifikasi akhir

- `npm run build` — **0 error** (ESM + CJS + .d.cts).
- `npm test` — **399/399 PASS, 0 fail**, berjalan sampai selesai di
  bawah `timeout` (durasi suite ±17 dtk; total perintah ±48 dtk).
  Rincian tes baru (+106): kernel 15, signal 8, services 9, events 18,
  unsupported 9, migration 10, blackbox 9, client 7, hb533-addendum 9,
  prewarm 9, payload 3. Cek resolusi tipe konsumen (`test:types`)
  lulus sebagai bagian dari `npm test`.
- Grep kata terlarang (`baileys|itsliaaa|ourin|whiskeysockets|zapo|
  whatsmeow`, segala kapitalisasi) atas seluruh pohon di luar
  `node_modules`/`dist`: **NIHIL** di luar baris yang
  mendokumentasikan pola grep itu sendiri di `WORKLOG.md` /
  `FOLLOWUP-REPORT.md`.
- Setiap tes regresi dibuktikan GAGAL tanpa fix-nya oleh worker
  pemilik (revert sementara per berkas → jalankan → pulihkan
  byte-identik).
- Tidak ada publish, push, remote git, koneksi WhatsApp sungguhan,
  perubahan nama/codename, atau kenaikan versi selama sesi ini.
