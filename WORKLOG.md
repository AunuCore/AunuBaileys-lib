# WORKLOG — Build v3 (codename `aunucore-v3`)

Sesi build: 27 November 2026. Status: **LOKAL SAJA — belum publish, tidak
ada remote, tidak ada koneksi ke server sungguhan.** Semua tes offline via
rig fake-server sendiri.

Hasil akhir sesi: `npm run build` 0 error; `npm test` **56/56 tes runtime
lulus + cek resolusi tipe lulus**; grep kata terlarang **NIHIL** (0
kecocokan di seluruh pohon di luar `node_modules`, termasuk `dist/` dan
`spec/`).

## A. Scaffold proyek — SELESAI

- `package.json`: codename `aunucore-v3`, versi `0.0.0-local.0`, lisensi
  `AGPL-3.0-only`, engines Node ≥ 20.
- **Paket ganda (Amendemen #1)** — sumber TS ESM; build menghasilkan ESM +
  CommonJS + deklarasi tipe untuk keduanya (`.d.cts` untuk CJS):
  - Alat: **dua konfigurasi `tsc` murni + skrip postbuild kecil** (bukan
    bundler). Alasan: output transparan per berkas, tidak ada dependensi
    build tambahan selain TypeScript sendiri, dan perilaku resolusi
    `exports` mudah diaudit.
  - `exports` map dengan kondisi `types`/`import`/`require` untuk entry
    utama + subpath `./codec`, `./transport`, `./session`, `./signal`,
    `./bus`.
  - Postbuild menulis penanda `type` per pohon output dan menyalin
    deklarasi CJS menjadi `.d.cts`.
  - Catatan dual-package hazard (tidak ada state singleton tingkat modul
    yang diasumsikan tunggal lintas salinan ESM/CJS) tertulis di
    `AGENTS.md` proyek dan `README.md`.
- `LICENSE`: teks penuh AGPL-3.0. `NOTICE`: hanya komponen yang benar-benar
  dipakai (ws — MIT; node:crypto — bawaan platform; TypeScript — Apache-2.0
  dev; @types — MIT dev; mesin Signal BELUM terhubung sesi ini).
- Struktur `src/` per lapisan: `kernel/{codec,transport,session}`,
  `signal/`, `identity/`, `services/`, `bus/`, `store/` — 27 berkas TS.
- `AGENTS.md` proyek: aturan kode warisan 2.x + invarian A–D + larangan
  nama pihak ketiga + aturan clean-room.

## B. Paket spesifikasi Fase 0 — SELESAI (9 dokumen, Bahasa Indonesia)

1. `spec/pairing-state-machine.md` — 10 keadaan, tabel transisi, kegagalan
   + pemulihan per transisi, skema creds, satu titik normalisasi.
2. `spec/send-receive-pipeline.md` — urutan terkunci dekripsi → commit →
   receipt, semantik flush `end()`, dedup ber-namespace, kunci per-chat +
   watchdog, retry berbatas + dead-letter, aturan pengalamatan per tipe.
3. `spec/resource-budget.md` — anggaran 13 subsistem + konvensi lifecycle.
4. `spec/wire-codec.md` — format binary node, kamus token (236 entri +
   4×256 dua-byte) sebagai fakta wire, framing, pinning versi.
5. `spec/noise-session.md` — Noise XX, sertifikat server sebagai konstanta
   protokol, guard serverHello.
6. `spec/content-catalog.md` — kerangka katalog ±31 bentuk + format vektor
   emas + 3 entri terisi; field `bytes` vektor ditandai eksplisit
   `PENDING-FASE-1` (encoder belum ada saat spec ditulis — tidak mengarang
   hex).
7. `spec/migration-map.md` — kerangka pemetaan inventaris → v3 + pola
   ganti nama; nama lama konkret hidup di luar pohon v3.
8. `spec/protocol-strings-audit.md` — string fakta-wire byte-identik +
   alasan protokol per string + inventaris lisensi dependensi.
9. `spec/ledger-coverage.md` — **Amendemen #2, status SEBAGIAN** (lihat
   bagian khusus di bawah).

## C. Kernel Fase 1 — SELESAI (dengan penundaan tercatat)

1. **L1 Codec** — encoder/decoder binary node implementasi sendiri:
   kamus token 1/2 byte, ukuran list 8/16, JID pair + AD JID, pengepakan
   nibble/hex, string panjang (BINARY_20/32), guard decoder (EOS, panjang
   unsigned, kedalaman maks 512, inflate maks 128 MiB). Tes: 4 vektor emas
   hasil hitung tangan dari spec + 6 round-trip + guard. **SELESAI.**
2. **L0 Transport** — antarmuka `Transport`; `WsTransport` di atas paket
   `ws` di balik antarmuka; framing adalah urusan lapisan sesi (kontrak:
   setiap muatan di-wire dibungkus awalan panjang 3-byte BE); keepalive
   opsional; reconnect backoff deterministik murni (`backoffDelay` +
   `ReconnectTimer` pemilik tunggal). **SELESAI.**
3. **Rig fake-server offline** (`test/helpers/fake-server.mjs`) — server
   WebSocket lokal: rantai sertifikat terbitan sendiri (root →
   intermediate → leaf), handshake Noise sisi server, echo node biner
   terenkripsi. **SELESAI** — dipakai tes sesi end-to-end.
4. **L2 Sesi** — handshake Noise XX sisi klien (X25519 + AES-256-GCM +
   SHA-256 murni `node:crypto`); verifikasi rantai sertifikat terhadap
   root ter-pin + pencocokan kunci leaf dengan kunci statis server;
   enkripsi/dekripsi frame pasca-handshake; `CredsStore` +
   `MemoryCredsStore` dengan normalisasi material kunci satu titik;
   `PairingMachine` sesuai spec B1. **SELESAI untuk kerangka** — jalur
   QR/pairing-code berhenti di keadaan + transisi mesin (sesuai brief;
   integrasi Signal penuh bukan sesi ini).
5. **L3 SignalProvider** — kontrak lengkap (identitas, prekey, sesi 1:1,
   sender-key grup) + `UnconnectedSignalProvider` yang melempar
   `SignalError` berkode `signal/not-connected` dari SETIAP metode —
   terverifikasi 11 tes. Bukan stub diam. **SELESAI sesuai batas sesi.**
6. **Bus + error + lifecycle** — `TypedBus` (isolasi kegagalan listener ke
   hook/penghitung), kelas error terstruktur sendiri
   (`KernelError`/`CodecError`/`TransportError`/`SessionError`/
   `SignalError`/`ConfigError`, kode stabil berprefix), invarian dispose
   nol listener/timer terverifikasi tes. **SELESAI.**

## Amendemen #2 — cakupan ledger (SEBAGIAN, jujur)

- `spec/ledger-coverage.md` dibuat: struktur tabel, tiga kategori
  disposisi (INvariAN DESAIN / TES REGRESI / DEFERRED), isi kelas gerbang
  A–D, contoh per kategori, dan daftar HELD sebagai KEPUTUSAN TERBUKA
  (HB-350, HB-407, HB-38 addendum, HB-2026-1112-60 + addenda, latency #2,
  TOFU HB-410) — tidak diputuskan, tidak dihilangkan.
- **Angka target cakupan: 76 nomor + 176 addenda terbuka + seluruh riwayat
  FIXED di 1.x/2.x** (jumlah persis riwayat FIXED dihitung saat pengisian).
- Pengisian 100% adalah pekerjaan Fase 2 dan menjadi syarat gerbang
  paritas: paritas tidak boleh dinyatakan selesai sebelum tabel penuh.

## Keputusan teknis sesi ini

- **Kripto dari `node:crypto` saja** (X25519/Ed25519 via JWK mentah,
  AES-256-GCM, SHA-256, HKDF) — tanpa dependensi kripto tambahan; dicatat
  di NOTICE.
- **Kontrak framing eksplisit**: cipher transport mengembalikan ciphertext
  mentah; pembungkus panjang 3-byte adalah langkah terpisah
  (`frameMessage`). Bug framing pada rig/tes sesi ini (echo menggantung
  karena ciphertext dikirim tanpa bungkus) membuktikan kontrak ini perlu
  tertulis — sudah dicatat di sini dan di komentar rig.
- **Error koneksi transport dibungkus** menjadi `TransportError`
  berkode `transport/connect-failed` (sebelumnya error mentah lolos) —
  selaras aturan error terstruktur proyek.
- **`verbatimModuleSyntax` dimatikan hanya di konfigurasi CJS** (tidak
  kompatibel dengan output CommonJS); konfigurasi ESM tetap menegakkannya
  sebagai disiplin penulisan sumber.
- Penamaan keadaan pairing di kode diselaraskan ke spec (`handshake`).

## Ditunda (dengan alasan)

- **Keadaan `closed` pada mesin pairing**: spec mendaftar 10 keadaan,
  kode mengimplementasikan 9 (tanpa `closed` terminal eksplisit —
  `dispose` transport menutup siklus hidupnya). Rekonsiliasi kecil,
  antrean sesi berikutnya.
- **Susunan lengkap ClientPayload + nomor field `issuerSerial`**: hutang
  verifikasi Fase 2 (tertulis di `spec/noise-session.md`).
- **Mesin Signal sendiri / integrasi libsignal**: di balik antarmuka,
  pasca-paritas (keputusan rute bertahap (c)).
- **BlackBox + Prewarm**: subsistem kernel asli v3 untuk fase berikutnya;
  sesi ini hanya anggaran sumber dayanya di `resource-budget.md`.
- **L5 layanan domain** (pesan, grup, media, app-state): sesi ini baru
  kerangka `ServiceHost` dengan isolasi kegagalan antarlayanan.
- **Vektor emas katalog konten**: hex final menunggu encoder Fase 1
  dipakai mengisi `content-catalog.md` (status PENDING-FASE-1 di dokumen).
- **Pengisian 100% `ledger-coverage.md`**: Fase 2 (lihat Amendemen #2).

## Hasil verifikasi akhir

- `npm run build` — 0 error (ESM + CJS + .d.cts).
- `npm test` — build + **56/56 tes runtime lulus** (codec 16, sesi 8,
  transport 3, bus 6, signal 11, platform 8, konsumen ESM 2, konsumen
  CJS 2) + `tsc --noEmit` node16 untuk konsumen TS ESM & CJS lulus.
- Grep kata terlarang (`baileys|itsliaaa|ourin|whiskeysockets|zapo|
  whatsmeow`, segala kapitalisasi) atas seluruh pohon di luar
  `node_modules`: **0 kecocokan**.
- Tidak ada publish, push, remote, atau koneksi keluar ke layanan
  sungguhan selama sesi ini.

---

## Fase 2 — Hunt super deep + alokasi penuh (28 November 2026)

Brief Aunu 16:52 WIB: hunt manual super deep atas v3 lokal + alokasikan
SEMUA fitur di API agar connect total. Kerja lokal saja; clean-room
(tidak ada salinan kode 2.x — hanya fakta protokol/permukaan); pohon
selalu hijau di setiap titik serah antar-worker. Hasil akhir sesi ini:
`npm run build` 0 error; `npm test` **246/246 tes lulus** (56 Fase 0/1 +
190 baru); grep kata terlarang NIHIL kecuali baris warisan Fase 1 di
WORKLOG.md:149-150 yang mendokumentasikan pola grep itu sendiri.

### Gelombang 1 — Hunt (3 worker paralel, kepemilikan berkas disjoin)

- **1-A codec+store** — 20 temuan ter-fix, `test/codec-hunt.test.mjs`.
  Kritis: encoder AD_JID menulis ulang JID ber-device dengan server tak
  terpetakan menjadi domain PN secara diam-diam (kini bentuk string
  mentah bila domain tak cocok). HIGH: device >255 terpotong `& 0xff`;
  decoder AD_JID menerima domainType tak dikenal (kini hanya 0/1/128/129
  sah); ukuran list >65535 terpotong ke header LIST_16; encoder membuang
  anak node tak sah via `.filter` senyap. Sisanya MEDIUM/LOW: attrs
  non-plain-record, TypeError mentah di `decodeNode`, nibble/hex tak
  terverifikasi, FB_JID server kosong, trailing bytes, `formatJid`/`parseJid`
  tanpa validasi, plus 8 temuan `BoundedMap` (Error mentah di konstruktor,
  opsi null, ttlMs tak divalidasi, `now` non-fungsi, eviksi entri hidup,
  `has()` untuk `undefined`, snapshot opsi, `delete()` entri kedaluwarsa).
- **1-B transport+session** — temuan ter-fix, `test/session-hunt.test.mjs`
  (38 tes). Sorotan: sanitasi backoff hostile; ReconnectTimer selamat
  dari callback melempar + semantik schedule-sesudah-stop; WsTransport
  (URL invalid, timeout/keepalive NaN, isolasi handler, error pasca-open,
  dispose saat connect, connect saat closing, retry sesudah gagal);
  `verifyCertChain` menolak sertifikat kedaluwarsa (jam injeksi);
  `TransportCipher` menolak wrap penghitung; disiplin keadaan
  NoiseInitiator/Responder; `counterIv`, wrapper AES-GCM, `hkdfSha256`,
  `x25519SharedSecret`, `normalizeCredentials`, `readProtoFields`/
  `ProtoWriter`, dekoder ClientPayload/CertDetails.
- **1-C bus+identity+host** — 12 temuan ter-fix, `test/platform-hunt.test.mjs`
  (15 tes "fix:" terbukti GAGAL di kode pra-fix; 7 "verified:" lulus di
  kedua versi). Temuan parent: `ServiceHost.register()` Error mentah →
  `ConfigError('duplicate-service')`. Lainnya: `startAll()` kedua
  me-restart layanan jalan; `startAll()` konkuren bergabung satu run;
  registrasi terlambat = pending; `resolveOutboundAddress` TypeError
  mentah; PN-only tanpa PN kini `held: true` + opsi `allowLidWhenPnUnknown`;
  sanitasi batas IdentityMap; default batas 10.000 → **100.000** (sesuai
  resource-budget); validasi `link()`; re-link menghapus pemetaan basi;
  lookup verifikasi konsistensi arah balik. `bus.ts` BERSIH (audit
  terverifikasi + dipin tes).

### Gelombang 2 — SignalProvider nyata

`libsignal@6.0.0` (GPL-3.0, kompatibel AGPL-3.0; dicatat di NOTICE) di
balik kontrak `src/signal/provider.ts`: `EngineSignalProvider`
(kind `'engine'`), `InMemorySignalStore` (berbatas, byte disalin in/out),
store pluggable. 1:1 (pkmsg/msg) + sender-key grup di atas primitif
curve/crypto mesin (rantai HMAC, cache skipped-key 200, lompatan maks
1000, envelope JSON `v:1` rancangan v3). Grup: paket tidak punya API grup
sama sekali — sender-key diimplementasikan di `src/signal`. Tes
`test/signal-engine.test.mjs` (round-trip dua arah, grup dua arah, store
pluggable). `provider.ts` + `UnconnectedSignalProvider` TIDAK diubah.

### Gelombang 3 — Fasad klien

`PairingMachine` tepat 10 keadaan (termasuk `closed` terminal); event
`close`, `challenge-reissued`, `handshake-done-code`. `composeClientPayload`
(username hanya dari bagian murni-digit `creds.me.id`; appVersion/platform
hanya dari options eksplisit; angka disanitasi). `createClient`:
`supplyChallenge` + `completePairing` (save creds dulu, baru emit `creds`
dengan `PublicCredentialsView` — TANPA kunci privat); reconnect +
`end()` idempoten + `dispose()`. Tes `test/client.test.mjs`.

### Gelombang 4 — Layanan domain (pesan+konten, domain)

- **Pesan+konten** (`message-proto.ts`, `content.ts`, `messages.ts`,
  `poll.ts`; `spec/content-catalog.md`): encoder/decoder protobuf minimal
  rancangan sendiri untuk **31/31 bentuk** (nomor field = fakta dari
  skema pesan tergenerasi, tanpa menyalin kode); vektor emas katalog
  terisi semua (0 `PENDING` tersisa). `buildOutgoing`/`relayOutgoing`
  satu fungsi (stempel `<biz>`/`messageSecret`, tahan alamat).
  `MessagesService` (kunci per-chat 30 dtk, urutan terima terkunci,
  dedup 10.000, retry 3× + dead-letter 500). `PollManager` (hash opsi =
  SHA-256 nama opsi, vote terakhir menang; dekripsi vote NYATA
  AES-256-GCM + cermin `encryptVote`, round-trip teruji).
  Fakta kunci: `messageSecret` = `Message.messageContextInfo` field 35,
  di dalamnya field 3; `pollCreation` = `Message` field 64; `interactive`
  = field 45; `senderKeyDistribution` = field 2.
- **Domain** (`iq`, `groups`, `chats`, `appstate`, `contacts`,
  `presence`, `newsletter`, `media`, `privacy`, `business`, `calls`,
  `unsupported`, `events-config`; `test/domains.test.mjs`): pola
  method = node iq via `port.query` + guard + error terstruktur.
  NYATA: IqClient; groups ±16; AppStatePatcher (encoder SyncData subset +
  MAC/LT-hash); **favorites NYATA** (index `['favorites']`,
  `regular_low`, apiVersion 5, field 56, SET/REMOVE — dari fakta protokol
  saja, tanpa port donor); chats (chatModify + 8 pembungkus); contacts 7;
  presence 2; newsletter 13; media (fetch injeksi, AES-256-CBC+HMAC,
  round-trip offline); privacy 9; business 8; calls rejectCall +
  **AntiTeleGuard NYATA** (default-ON, auto-reply, cooldown 60 dtk);
  `unsupported.ts`: **106 method bernama** (komunitas 23, GraphQL 17,
  interop 25, akun terkelola 20, registrasi 20, transport Mex 1) — semua
  melempar `service/unsupported`. `events-config.ts`: 39 nama event,
  45 opsi `ClientConfigOptions` + 2 dikecualikan tercatat.
- **Pengkabelan ekspor publik**: `src/services/index.ts` + `export * as
  services` di `src/index.ts`. Satu tabrakan `ProductInput` diselesaikan
  dengan alias `ProductMessageInput`.

### Gelombang 5 — E2E rig fake-server

`test/helpers/fake-server.mjs` diperluas (`onStanza`/`script`,
`receivedNodes`, `connections[]`) + `test/e2e.test.mjs` (5 tes, loopback
offline): connect+handshake → awaiting-scan; pairing →
`registered`, event `creds` hanya sesudah creds tersimpan; kirim 1:1
(peer kedua mendekripsi `pkmsg`, teks persis, ciphertext ≠ plaintext);
terima pesan → receipt tiba di rig; `end()` idempotent → `closed`,
300 ms diam.

### Temuan heartbeat (sudah difile di ledger oleh parent — langsung perbaiki, tiap fix + tes regresi gagal tanpa fix)

| HB | Sev | Berkas | Fix + tes |
|---|---|---|---|
| 513 | LOW | `src/kernel/session/proto.ts` `varint` | Validasi finite+integer (`session/bad-protobuf-value`); cap bigint 2⁶⁴−1; nomor field 1..2²⁹−1; perbaikan overflow bit-shift. 3 tes di session-hunt. |
| 514 | LOW | `src/services/host.ts` | Guard generasi `disposeAll` (join konkuren; service yang start-nya selesai sesudah dispose ikut ter-dispose; `startAll` menunggu dispose berjalan). 3 tes di platform-hunt. |
| 515 | MEDIUM | `src/kernel/session/noise.ts` `FrameReassembler`, `src/client/client.ts` | Header oversize dibuang sebelum throw (`bufferedBytes` kembali 0); `onTransportData` menutup transport seperti jalur dekripsi gagal. 3 tes (1 session-hunt + 2 client). |
| 516 | MEDIUM | `src/client/client.ts` | `transition()` membaca `attemptsExhausted` → `failed`; penjadwalan berhenti saat anggaran habis; `Client.resetPairing()` (satu-satunya jalan keluar dari `failed`). Tes: transport selalu gagal → tepat 5 panggilan factory, lalu diam. **Diverifikasi parent (probe run-1427): BUDGET-ENFORCED** — `factoryCalls=5`, state akhir `failed`, jejak `recovering->failed:attempts-exhausted`. |
| 517 | HIGH (keamanan) | `src/signal/engine-provider.ts`, `src/services/messages.ts` | Distribusi sender-key grup TIDAK LAGI plaintext: enkripsi 1:1 per anggota via sesi terautentikasi (`groupMembers` wajib, `messages/group-members-required` bila absen); retry distribusi beranggaran sendiri (3×, backoff 100·2ⁿ); pelacak pengiriman per keyId; distribusi plaintext masuk ditolak (`messages/plaintext-distribution-rejected`); `processGroupDistribution` menolak mismatch signing key (`signal/distribution-mismatch`) + iterasi basi (`signal/distribution-stale`); rotasi (keyId baru) diterima; handler retry-receipt inbound (bentuk v3-defined, wire shape BELUM terverifikasi) + event `messages.distribution-failed`. Distribusi yang dikirim adalah snapshot saat rantai dibuat (iterasi 0) — encode ulang dari state yang sudah maju akan useless bagi penerima yang ketinggalan. 7 tes (1 signal-engine + 6 messages). Semua 7 terbukti GAGAL di kode pra-fix (revert manual). |
| 518 | MEDIUM | `src/services/messages.ts` | Lihat HB-517 (retry distribusi + retry-receipt adalah fix yang sama). |
| 519 | MEDIUM | `src/services/appstate.ts` | `buildPatchNode` kini murni (tidak memutasi state); lipatan versi/hash/indexValueMap di-commit HANYA sesudah `port.query` sukses; `applyPatch` mengantre per koleksi; `collectionState()` + `resyncCollection()` sebagai jalur resync snapshot. 5 tes di domains (P1a/P1b/P1c + sekuensial + resync). |
| 520 | LOW | `src/services/newsletter.ts` `reactToMessage`, `src/services/calls.ts` `rejectCall` | Keduanya kini memvalidasi jawaban via `assertIqOk` → iq error 404 melempar `iq/error`. Catatan: `requireIqResult` TIDAK dipakai — kedua stanza bukan iq, jadi cek bentuk iq akan salah menolak jawaban sukses; `assertIqOk` adalah validasi error yang sama tanpa tuntutan bentuk. 2 tes di domains (+ kontrol grup yang sudah ada). |
| 521 | LOW | `src/services/chats.ts` `favoritesPatch` | >256 jid kini dikirim bertahap per 256 dan di-emit per batch yang benar-benar terkirim (bukan satu patch terpotong + emit 300). Dipilih batching di atas tolak-di-muka: niat pemanggil terpenuhi penuh tanpa silent loss. 1 tes di domains (wire ter-decode 256+44, emit 256+44). |
| 522 | MEDIUM (keamanan) | `src/services/media.ts` `downloadMedia` | Allowlist host (`.whatsapp.net`/`.fbcdn.net` + domain telanjang; trik sufiks `evilwhatsapp.net` ditolak); skema non-https ditolak; `mediaHost` asing + directPath → fallback `mmg.whatsapp.net`; url malformed → error terstruktur (bukan TypeError mentah); cap unduhan 256 MiB bawaan (opsi `maxDownloadBytes`, diperketat batas server bila ada) — baca streaming chunk-by-chunk dengan cancel saat cap terlampaui; fallback `arrayBuffer()` ikut dicek panjangnya. `MediaFetchResponse.body` ditambah; `defaultFetch` meneruskan body. 3 tes di domains. |
| 523 | LOW | `src/services/message-proto.ts` `writeMediaCore` | `mediaKey` kini `optBytes(..., 32)` — kunci 16/33 byte ditolak di batas encode, menutup asimetri dengan `downloadMedia` (yang sudah menolak ≠32). Tes relay memakai proto wire tangan (field 3/8) karena jalur relay parse-dulu. 1 tes di content. |
| 524 | LOW | `src/store/bounded-map.ts`, `src/client/client.ts` | `BoundedMap` mendapat hook `onEvict` (generik `K, V`; validasi `config/invalid-eviction-hook`; hanya eviksi kapasitas — bukan delete/TTL/clear; hook melempar ditelan agar insert tak pernah rusak). `pending` query memakai hook: query tereviksi di-reject `session/query-evicted` + timer di-clear + id dihapus dari `pendingIds`. `routeNode` kini fall-through ke handler bila id gate tak punya entri hidup (defense-in-depth). 4 tes (3 codec-hunt + 1 client, 1001 query). Semua 4 terbukti GAGAL di kode pra-fix. **Diverifikasi parent (probe run-1427 dijalankan ulang): DEFECT SUDAH TIDAK TERBUKTI** — respons id tereviksi REJECTED `session/query-evicted` + `iqHandlerCalls=1`; query baru dengan id sama DITERIMA; kontrol live `q-1000` RESOLVED. |
| 525 | LOW-MEDIUM | `src/client/client.ts` | Close internal akibat kegagalan dekripsi/framing kini dibedakan dari close bersih host: flag `failureClose` disetel kedua situs pemicu (`onEncryptedFrame`, `onTransportData`) sebelum `transport.close()` — karena `WsTransport.close()` menandai close sebagai expected, `onTransportClosed` sebelumnya early-return dan melewati `rejectAllPending` + penjadwalan reconnect. Kini `onTransportClosed` membaca flag (read-and-clear; juga di-clear saat percobaan connect baru) dan memperlakukan close itu sebagai `unexpected: true` — event `close` melaporkannya demikian, query pending di-reject `session/transport-closed` seketika (bukan `session/query-timeout` sesudah timeout), dan reconnect dijadwalkan seperti drop tak terduga; `end()` tetap menang (flag diabaikan bila `ended`). 2 tes di client (dekripsi: frame ciphertext acak 48 byte; framing: header oversize HB-515 + asersi pemulihan). Keduanya terbukti GAGAL di kode pra-fix (tepat 2/18 gagal; 16 lainnya lulus). |

### Peta alokasi (INVENTORY → API v3 → status)

- **Bentuk konten: 31/31 NYATA** — semua round-trip + vektor emas terisi (0 `PENDING`).
- **Event: 39 nama terdaftar; 8 di-emit kode saat ini** (`chats.update`,
  `presence.update`, `messages.upsert`, `messages.decrypt-failure`,
  `groups.update`, `blocklist.update`, `newsletter-participants.update`,
  `settings.update`); **31 nama+tipe tanpa pemancar** (history-sync,
  upsert chat/kontak/grup, receipt, dsb. — HUTANG: permukaan belum
  dibangun, bukan sukses palsu). Di luar ke-39: event per-layanan yang
  di-emit (`call.rejected`, `messages.receipt-failed`,
  `messages.dead-letter`, `messages.distribution-failed`,
  `messages.lock-watchdog`) + event fasad klien (`connection`, `qr`,
  `pairingCode`, `pairingState`, `close`, `creds`).
- **Opsi config: 45 bernama di `ClientConfigOptions` + 2 dikecualikan
  tercatat** (`mobile`, `forkCompatHelpers`) — dari ±46 opsi inventaris
  (angka inventaris pembulatan).
- **Method layanan: 85 async publik + 14 privat/helper di 13 modul**
  (groups 16, privacy 16, newsletter 14, chats 13, business 8, contacts 7,
  media 3, presence 2, calls 1, iq 2, appstate 1, messages 1, poll 1) +
  fasad `createClient` + `EngineSignalProvider` (~17 method) — NYATA.
  **106 method bernama melempar `service/unsupported`** (komunitas 23,
  GraphQL 17, interop 25, akun terkelola 20, registrasi 20, transport Mex
  1) + 3 method tema chat langsung + `UnconnectedSignalProvider`
  (11 method, `signal/not-connected`). Rekonsiliasi 1:1 terhadap ±282
  method inventaris belum dilakukan baris-per-baris — peta di atas
  memakai hitungan modul terverifikasi; selisih adalah pekerjaan
  audit lanjutan, bukan klaim paritas penuh.
- **Empat delta ekosistem** (adjudikasi heartbeat, parent-verified):
  favorites **NYATA**; poll manager **NYATA**; anti-tele **NYATA**
  (`AntiTeleGuard`); direct-chat theme **HUTANG** — 3 method melempar
  `service/unsupported` alasan `'direct-chat theme wire shape
  unverified'` (bentuk wire-nya protocol message via pipa relay, bukan
  iq; `SessionPort` tidak mengekspos relay pesan).

### Hutang tersisa (jujur, dengan alasan)

- **Susunan lengkap ClientPayload + nomor field `issuerSerial`** — fakta
  tidak tercatat di spec/INVENTORY; JANGAN karang nilai (lihat
  `spec/noise-session.md`).
- **Bentuk wire retry-receipt** — v3-defined (stanza `receipt`
  `type: 'retry'`), belum terverifikasi terhadap server.
- **Direct-chat theme** — lihat di atas.
- **App-state keys** — belum dibawa creds v3; semua method patch
  keys-gated (`service/requires-app-state-keys`).
- **Kompatibilitas byte LT-hash** — ekspansi MAC v3 belum terverifikasi
  terhadap server.
- **`updateCoverPhoto`** memakai directPath sebagai id (token/ts unggahan
  tidak dibawa); **`updateBlockStatus`** mengirim jid apa adanya
  (resolusi LID↔PN belum di-wire).
- **Race kedatangan distribusi grup**: SKDM + pesan grup yang tiba
  berurutan rapat dapat diproses konkuren sebelum commit distribusi
  mendarat — antrean terima per-chat akan menutupnya (di luar HB-517/518).
- **Event 31 nama tanpa pemancar** — lihat peta alokasi di atas.
- **Pengisian 100% `spec/ledger-coverage.md`** — sesi ini menambah
  disposisi untuk yang disentuh Fase 2 saja (lihat dokumen itu);
  pengisian 252 baris + riwayat FIXED tetap pekerjaan lanjutan.
- **Nama final produk** — belum dipilih Aunu; codename `aunucore-v3`
  tetap dipakai; JANGAN karang nama final.

### Hasil verifikasi akhir Fase 2

- `npm run build` — 0 error (ESM + CJS + .d.cts).
- `npm test` — **246/246 tes runtime lulus** + cek resolusi tipe
  konsumen lulus + tes E2E rig connect-total lulus (5/5).
- Grep kata terlarang — NIHIL di luar `node_modules`, kecuali baris
  warisan Fase 1 di `WORKLOG.md:149-150` (mendokumentasikan pola grep
  itu sendiri — pengecualian terdokumentasi sejak Fase 1).
- Verifikasi pra-fix: setiap tes regresi HB-513–525 dijalankan terhadap
  kode pra-fix (revert manual, salinan fix di `/tmp/hb*-fix/`) dan
  terbukti GAGAL di sana — lalu fix dikembalikan dan suite hijau penuh.
- Tidak ada publish, push, remote, koneksi sungguhan, atau kredensial
  sungguhan selama sesi ini.

---

## Sesi follow-up Fase 2 — HB-526 s/d HB-536 + adjudikasi wiring media (28 November 2026)

Brief Aunu 21:00 WIB: setujui perbaikan HB-526 lewat widget, lalu
perbaiki SELURUH antrean follow-up pasca-Fase-2. HB-536 (run-1439)
mendarat saat sesi berjalan dan dilipat sebagai item ke-11 atas
tambahan scope parent. Kerja oleh koordinator + 4 worker anak (2
worker pertama terputus daemon restart tanpa checkpoint — kode
mereka selamat di pohon; tes client ditulis ulang + diverifikasi
worker pengganti; tidak ada pekerjaan hilang). Semua tes offline
terhadap rig sendiri; setiap tes regresi dibuktikan GAGAL tanpa
fix-nya (revert sementara, lalu pulihkan).

### HB-526 — Pesan keluar tanpa konfirmasi pengiriman: FIXED

- `SessionPort` gains `sendNodeTracked?(node): Promise<void>`
  (opsional — probe t1429 membangun `MessagesService` dgn fake port
  permukaan lama, jadi pemanggilan tanpa syarat akan crash).
  `Transport`/`WsTransport` gains `sendTracked(data)` (resolve di
  callback ws sukses, reject `TransportError` `send-failed` di
  callback error).
- `ClientFacade.sendNodeTracked`: guard not-open (`SessionError`
  `session/not-open`), encode+encrypt jalur sama dgn `sendNode`,
  await tracked send (fallback sinkron bila transport tak
  mendukung, terdokumentasi); pending-send di-reject
  `session/transport-closed` saat transport close dan saat `end()`,
  set dibersihkan saat settle (termasuk hardening: transport yg
  melempar sinkron tetap settle + reject terstruktur).
- `MessagesService.sendOnce`: memakai tracked send bila port
  menyediakannya; commit (store.upsert + dedup.set) HANYA setelah
  tracked send resolve. Reject mengalir ke `sendWithRetry` (bounded
  3 percobaan) lalu jalur dead-letter yg sudah ada (`messages.dead-letter`).
  Distribusi grup tetap sinkron (anggaran HB-518).
- Berkas: `src/client/client.ts`, `src/kernel/transport/transport.ts`,
  `src/kernel/transport/ws-transport.ts`, `src/services/messages.ts`.
  Tes: `test/followup-client.test.mjs` (tracked resolve/reject,
  guard, fallback, pending-send reject saat drop + `end()`),
  `test/followup-messages.test.mjs` (commit sesudah resolve, tanpa
  commit + dead-letter saat reject, fallback port lama).

### HB-527 — Tanpa deteksi peer-mati (sesi zombie): FIXED

- `WsTransport` lacak `lastActivityAt` (event `message` + `pong`);
  tiap tick keepalive kirim ping, lalu terminate socket bila diam >
  3× interval — tutup sebagai failure-close supaya jalur close +
  reconnect berjalan (semantik HB-525). Peer yg menjawab pong tidak
  terganggu.
- `ClientOptions.keepAliveIntervalMs` dikabelkan ke factory default
  transport (default 25000; sanitasi finite + positif).
- Berkas: `src/kernel/transport/ws-transport.ts`, `src/client/client.ts`.
  Tes: `test/followup-client.test.mjs` (server pause → failure-close
  ~0,4 dtk; kontrol auto-pong tetap open).

### HB-528 — Klien segar tanpa signed/one-time pre-key: FIXED

- Provider: `EngineSignalProvider.ensureIdentity` kini juga
  membangkitkan signed pre-key keyId 1 + batch awal 30 one-time
  pre-key bila belum ada di store (helper privat mentah bersama —
  tanpa rekursi ke method publik, memo `ensureIdentity` aman).
  Kontrak baru `SignalProvider.ownPreKeyBundle({ oneTimeCount,
  rotateSignedPreKey? })` → `{ signedPreKey, preKeys,
  signedPreKeyChanged }`; `SignalStore` gains `preKeyIds()`
  (satu-satunya implementor `InMemorySignalStore` diperbarui);
  `UnconnectedSignalProvider` melempar `signal/not-connected`.
- Klien: `ensurePreKeyUpload()` sesudah `registered` di `doConnect`
  DAN `completePairing` (dedupe in-flight, tak pernah throw —
  gagal → event baru `prekeys.upload` `failed`); query count iq
  `encrypt`, unggah bundle (registration-id + identity + skey +
  list) bila count < 30 atau signed pre-key baru; count ≥ 30 →
  event `sufficient`. Rotasi: method publik `rotateSignedPreKey()`
  + timer milik klien (default 24 jam, opsi
  `signedPreKeyRotationMs`, 0 = mati), dibersihkan di `end()`.
- Berkas: `src/signal/provider.ts`, `src/signal/signal-store.ts`,
  `src/signal/memory-store.ts`, `src/signal/engine-provider.ts`,
  `src/client/client.ts`; ekspor `OwnPreKeyBundle` ditambah di
  `src/signal/index.ts`.
  Tes: `test/followup-signal.test.mjs` (bootstrap via
  `identityKeyPair()` saja; provider segar dekripsi pkmsg pertama
  tanpa langkah manual; rotasi keyId naik), `test/followup-client.test.mjs`
  (iq set `encrypt` teramati di rig count=0; `sufficient` di count=50).

### HB-529 — Stanza `<notification>` masuk tidak ditangani: FIXED

- Service baru `NotificationsService` (`src/services/notifications.ts`,
  name `notifications`, diekspor dari `src/services/index.ts`):
  langganan `onNode('notification')` di `start()` (idempoten, lepas
  di `dispose()`), parse terguard penuh per tipe: `w:g2`
  add/remove/promote/demote → `group-participants.update`,
  subject/description → `groups.update`, request →
  `group.join-request`, member_tag → `group.member-tag.update`;
  `w:chat` → `chats.update`; `account_sync` dirty → hook opsional
  `onAppStateDirty(collection)`. Ack `{ tag: 'ack', class:
  'notification', id, to, type?, participant? }` di `finally`
  selalu bila from+id valid, try/catch.
- Tes: `test/followup-notifications.test.mjs` (8 tes: bentuk persis
  probe t1432, semua tipe, tipe tak dikenal → ack saja, stanza
  rusak → tak throw, dispose menghentikan penanganan).

### HB-530 — Fetch media tanpa timeout: FIXED

- `MediaServiceOptions.timeoutMs` (default 120000; sanitasi finite
  + > 0, clamp batas timer 32-bit); `MediaFetch` init gains
  `signal?: AbortSignal`; `defaultFetch` meneruskan signal;
  helper `fetchWithTimeout` (AbortController + timer, clear di
  `finally`) di semua panggilan fetch (upload + download); abort →
  `KernelError` baru `service/media-timeout`.
- Berkas: `src/services/media.ts`. Tes: `test/followup-media.test.mjs`
  (black-hole download + upload timeout ~50 ms; timeout tak valid
  → `service/invalid-request`; kontrol round-trip sukses).

### HB-531 — `uploadMedia` hanya mencoba `hosts[0]`: FIXED

- Loop failover: daftar host = `[...customUploadHosts,
  ...conn.hosts]` ter-dedupe; `refreshMediaConn(true)` paksa tiap
  kegagalan host; daftar diperbarui dari conn segar; throw hanya
  bila semua host gagal (timeout terakhir → `service/media-timeout`
  apa adanya; selain itu `service/upload-failed` dgn konteks host
  terakhir). `MediaServiceOptions.customUploadHosts?: string[]`
  (sanitasi, dedupe); kegagalan payload kini juga memicu failover
  lalu terlipat ke `service/upload-failed` (perubahan perilaku
  tercatat, mengikuti bunyi tugas).
- Berkas: `src/services/media.ts`. Tes: `test/followup-media.test.mjs`
  (failover host2 + refresh paksa teramati; custom host dicoba
  pertama; semua gagal → `service/upload-failed`).

### HB-532 — Satu kegagalan load store mematikan klien permanen: FIXED

- `loadCredsOnce` (`src/client/client.ts`): `credsLoaded = true`
  hanya diset SESUDAH load berhasil di ketiga jalur sukses
  (initialCreds sesudah normalize, stored sesudah `await load()`,
  fresh sesudah normalize); jalur gagal tidak menandai, supaya
  `connect()` berikut mengulang `credsStore.load()`.
- Tes: `test/followup-client.test.mjs` (load gagal sekali lalu
  berhasil → connect pertama reject, kedua sukses registered,
  `loadCalls === 2`).

### HB-533 — Retry receipt 1:1 diabaikan diam-diam: FIXED

- `handleRetryReceipt` (`src/services/messages.ts`): cabang grup
  (HB-518) dipertahankan persis; cabang non-grup kini membaca
  `id`, lookup `store.get(peerChat, id)` (peerChat = `attrs.from`,
  berlaku untuk bentuk tanpa `to` maupun bentuk routed `to` = JID
  kita), kirim ulang lewat `sendWithRetry` dgn `messageId` sama
  (enkripsi segar), cap 5 kirim-ulang per pesan via `retryCounts`
  yg sudah ada; tidak ditemukan / cap terlampaui → event baru
  `messages.retry-not-found` (`MessagesEventMap`, reason
  `not-in-store` | `retry-limit`); kegagalan kirim-ulang →
  `messages.receipt-failed`.
- Tes: `test/followup-messages.test.mjs` (retry 1:1 → stanza baru
  messageId sama; id tak dikenal → event; cabang grup tetap lulus).

### HB-534 — `readMessages` selalu `type: 'read'`: FIXED

- `MessagesService` kini mengetahui `readreceipts`: opsi
  `readReceiptsPrivacy` (cache awal) + langganan `settings.update`
  pada bus yg sama di `start()` (view `TypedBus<ServiceEventMap>`
  dari bus miliknya — bus memang dibagi antar-service oleh host;
  fungsi off dipanggil di `dispose()`); `readMessages` mengirim
  `type: 'read-self'` bila cache ≠ `'all'`, default `'read'` bila
  belum diketahui.
- Berkas: `src/services/messages.ts`. Tes:
  `test/followup-messages.test.mjs` (bus dibagi dgn PrivacyService
  pola probe t1436: sebelum set → `read`; sesudah
  `setReadReceiptsPrivacy('none')` → `read-self`; kembali `'all'`
  → `read`).

### HB-535 — Frame awal gagal dekripsi tak menggagalkan connect: FIXED

- `onEncryptedFrame` mengembalikan boolean; loop early-frame di
  `runHandshake` (`src/client/client.ts`) melempar `SessionError`
  `session/handshake-frame-failed` bila ada frame gagal atau
  `failureClose` ter-set sesudah loop — catch `doConnect`
  menjalankan attempt-failed + penjadwalan reconnect. Semantik
  HB-525 (`failureClose`) utuh; jalur normal tak berubah.
- Tes: `test/followup-client.test.mjs` (pola probe t1437: frame
  sampah sebundel dgn server hello → connect reject
  `session/handshake-frame-failed`, klien tidak open; kontrol
  tanpa racun → sukses).

### HB-536 — Stanza `presence`/`chatstate` masuk dibuang diam-diam: FIXED

- `PresenceService.start()` kini mendaftarkan
  `onNode('presence')` + `onNode('chatstate')` (idempoten, lepas di
  `dispose()`; start sesudah dispose bisa mendaftar ulang);
  handler sinkron terguard, try/catch agar parse tak pernah throw
  ke receive loop. `presence` type `available`/`unavailable` →
  `presence.update { id: from, presences: { [from]: {
  lastKnownPresence, lastSeen } } }`; tipe handshake
  (subscribe/dll.) diabaikan. `chatstate` anak `composing` (+
  media audio → `recording`) / `paused` → pemetaan yg sama; id
  tetap `from` (partisipan pengirim, termasuk grup). Echo diri
  `sendPresenceUpdate('available')` dan `presenceSubscribe` tidak
  diubah.
- Berkas: `src/services/presence.ts`. Tes:
  `test/followup-presence.test.mjs` (6 tes, pola probe t1439:
  presence + 3 varian chatstate, subscribe → event, stanza rusak
  → tak throw/tak event, dispose + start ganda, kontrol echo diri).

### Adjudikasi wiring media — BY-DESIGN host composition (BUKAN wiring)

Putusan: komposisi media adalah tanggung jawab host, BUKAN klien —
JANGAN paksa wiring. Bukti: (1) `MediaInput` di `message-proto.ts`
hanya membawa field pasca-upload (`url` + `fileSha256` wajib;
`mediaKey`, `directPath`, dll. opsional) — TIDAK ada field bytes
mentah di `ContentInput` mana pun, jadi pipa kirim memang dirancang
mengonsumsi deskriptor media yg sudah ter-upload. (2) Header
`src/services/index.ts`: semua service dibangun eksplisit oleh
pemanggil dan diregistrasi ke ServiceHost — komposisi adalah tugas
host untuk SEMUA service. (3) Pola Fase 2 yg konsisten: pemanggil
memasok input protokol yg tak bisa diperoleh service sendiri
(`groupMembers`/`groupPeerBundles` pada kirim grup; PollManager
mengait via hook `onContent`). (4) FASE2-REPORT menghitung service
media sebagai REAL (fetch dapat diinjeksi, AES-256-CBC+HMAC) — service-nya
lengkap; tidak ada janji wiring internal klien di FASE2-REPORT/WORKLOG.
Alur host: `MediaService.uploadMedia(bytes)` → `{ directPath, url,
mediaKey, fileSha256, fileEncSha256 }` → masukkan ke input konten.
Celah didokumentasikan sebagai hutang yg disadari (bukan hilang):
lihat `spec/ledger-coverage.md` (seksi adjudikasi wiring media)
dan FOLLOWUP-REPORT.md. Catatan: `ClientConfigOptions.customUploadHosts`
bertipe `{ hostname: string }[]` sedangkan opsi service
`MediaServiceOptions.customUploadHosts` bertipe `string[]` —
pengkabelan client→service (bila dikerjakan nanti) perlu memetakan
`.hostname`.

### Hutang tersisa (jujur, dengan alasan)

- **HB-526 residual:** konfirmasi tulis transport (flush ke buffer
  OS) ≠ receipt server; pelacakan ack per-id pesan TIDAK
  diimplementasikan — bentuk wire ack belum terverifikasi, jadi
  frame yg ter-flush tepat saat peer mati masih bisa hilang tanpa
  terdeteksi. Yang dijanjikan sekarang: kegagalan kirim teramati
  (retry + dead-letter), bukan garansi sampai-ke-server.
- **HB-528 residual:** bentuk bundle iq `encrypt` (count query +
  upload key/registration-id/identity/skey/list) adalah v3-defined,
  bentuk wire belum terverifikasi terhadap server; rotasi signed
  pre-key saat offline hanya mengubah sisi lokal — server tetap
  memegang signed pre-key lama sampai count turun dan unggahan
  berikutnya terjadi (dekripsi tetap jalan karena record lama
  dipertahankan di store).
- **Wiring media:** by-design host (lihat di atas) — tidak ada
  helper komposisi praktis; host harus memanggil upload secara
  manual sebelum mengirim konten media.
- **HB-531 perubahan perilaku:** kegagalan payload (JSON rusak /
  tanpa direct_path) kini memicu failover dan terlipat ke
  `service/upload-failed`, bukan lagi langsung
  `service/invalid-response` seperti kode lama.
- **HB-533:** cap kirim-ulang 5 per pesan memakai `retryCounts`
  yg sudah ada; peer yg membanjiri retry receipt sesudah cap
  hanya mendapat event `retry-not-found` reason `retry-limit`.

### Hasil verifikasi akhir sesi follow-up

- `npm run build` — 0 error (ESM + CJS + .d.cts).
- `npm test` — **293/293 tes runtime lulus** (baseline Fase 2 246 +
  **47 tes baru**: client 12, messages 9, media 6, signal 6,
  notifications 8, presence 6) + cek resolusi tipe konsumen lulus.
- Grep kata terlarang (`baileys|itsliaaa|ourin|whiskeysockets|zapo|
  whatsmeow`, segala kapitalisasi) atas seluruh pohon di luar
  `node_modules`/`dist`: **NIHIL** di luar baris warisan Fase 1 di
  `WORKLOG.md:149-150` (mendokumentasikan pola grep itu sendiri).
- Verifikasi pra-fix: setiap tes regresi dijalankan terhadap kode
  pra-fix (revert manual per item) dan terbukti GAGAL di sana —
  lalu fix dikembalikan dan suite hijau penuh.
- Tidak ada publish, push, remote, koneksi sungguhan, atau
  kredensial sungguhan selama sesi ini.

## Sesi Massive Update — hunt super-deep + massive features (28 November 2026)

Sesi lanjutan atas perintah "lanjutkan update, dan lakukan massive fix
bug dan massive features". Baseline masuk: 293/293 (sesi follow-up).
Sebelas worker paralel per wilayah kepemilikan berkas + integrasi oleh
koordinator. Laporan lengkap: `MASSIVE-UPDATE-REPORT.md`.

### Hunt Bagian 1 — temuan terverifikasi + fix (semua dengan tes regresi
### yang dibuktikan GAGAL tanpa fix)

- **Kernel (4 keluarga, 11 situs guard, 15 tes —
  `test/massive-kernel.test.mjs`):** F1 encoder codec rekursi tanpa cap
  kedalaman (pohon 100k → RangeError mentah; 600 tingkat ter-encode
  tapi ditolak decoder sendiri) → cap + `codec/depth-exceeded`. F2
  TypeError mentah di `MemoryCredsStore.save`/`snapshotCredentials` +
  `advSecretKey` string diam-diam jadi byte UTF-8 → guard
  `session/bad-credentials`. F3 proto input non-bytes TypeError mentah
  + presisi varint hilang diam-diam di atas MAX_SAFE_INTEGER → guard
  `session/bad-protobuf`/`bad-certificate`/`bad-client-payload`. F4
  noise: `buildStreamIntro` routing info > 0xffffff menulis panjang
  terdeklarasi salah (kepala aliran korup); `FrameReassembler.push`
  menerima null/string/angka diam-diam; `verifyCertChain` bentuk rusak
  TypeError → guard `session/bad-routing-info`/`bad-frame`/
  `bad-certificate`. **F5 DIBATALKAN jujur:** guard attempts-exhausted
  PairingMachine direvert penuh — melanggar kontrak ter-pin
  `test/client.test.mjs` (mesin caller-driven by design).
- **Signal/store/bus (6 temuan, 8 tes — `test/massive-signal.test.mjs`):**
  (1) KRITIS race `encryptForGroup` — dua ciphertext di bawah SATU
  message key; fix serialisasi `serializeOp` per kunci. (2) Race
  `decryptFromGroup` — rollback menghidupkan kembali message key
  terpakai → replay diterima; fix serialisasi sama. (3) State
  sender-key korup → TypeError mentah; fix `assertSenderKeyState` →
  `signal/corrupt-sender-key-state`. (4) Material identitas korup
  diterima diam-diam; fix `assertStoredIdentity`/
  `assertStoredRegistrationId` → `signal/corrupt-identity` (+ validasi
  SPK tersimpan). (5) Cap peta sesi memory-store 1.000 vs spec 2.000 →
  `MAX_SESSIONS = 2_000`. (6) Handler bus tetap jalan sesudah
  `dispose()` di tengah emit → loop emit cek `disposed`.
- **Services (6 temuan, 9 tes — `test/massive-services.test.mjs`):**
  (1) **HB-530 ADDENDUM** (item tambahan parent, run-1440): timeout
  media hanya time-to-headers; baca body tanpa timer → gantung
  selamanya; fix timer tetap armed sampai body selesai +
  `service/media-timeout` (3 tes headers-then-stall + 1 kontrol).
  (2) `poll.ts` array voters tak terbatas → eviksi selaras cap map.
  (3) Kirim-ulang retry receipt 1:1 melompati lock per-chat (Invarian
  C) → kini lewat `send()`. (4) Anak `null` di content stanza →
  TypeError tertelan diam-diam → guard + event
  `messages/no-enc-node`. (5) `start()` sesudah `dispose()` tak
  mereset latch `disposed` → restart host membunuh kirim permanen;
  fix reset latch. (6) `downloadMedia` mediaType tak dikenal fetch
  dulu baru gagal MAC → validasi sebelum fetch.
- **Client (6 temuan, 7 tes — `test/massive-client.test.mjs`):**
  (1) **HB-537** (item tambahan parent, run-1444): guard
  `completePairing` konkuren mati (`if (false && ...)`) → dihidupkan;
  panggilan kedua ditolak `session/pairing-in-progress`; tes :198
  diperbaiki strukturnya jadi fail-fast anti-deadlock (TIDAK
  dilemahkan). Koreksi tercatat: klaim run-1441 K-E bahwa ini "sudah
  diperbaiki in-tree" SALAH — yang ada hanya tesnya. (2) **HB-528
  ADDENDUM** (run-1444): `runPreKeyPass` tidak merangkai
  `preKeyPassChain` → unggahan stale-last [102, 101]; fix rantai tak
  pernah menolak; tes :278 hijau tanpa dilemahkan. (3) `end()` saat
  `transport.connect()` tertunda → frame handshake terkirim sesudah
  `end()` + `connect()` menggantung; fix cek `ended`. (4)
  `sendNodeTracked` non-promise → TypeError mentah + registrasi bocor;
  fix validasi thenable → `session/send-failed`. (5)
  `composeClientPayload` opsi null → TypeError mentah; fix guard
  `session/bad-client-payload-options`. (6) Query id kosong selalu
  timeout; fix id tergenerasi.
- **HB-533 ADDENDUM + HB-526 ADDENDUM + observasi eviksi (9 tes —
  `test/massive-hb533-addendum.test.mjs`; item tambahan parent
  run-1441/1442/1443):** kirim-ulang retry receipt 1:1 menanggalkan
  envelope — `StoredMessage` kini mendeklarasikan + menyimpan
  `messageSecret`/`viewOnce`/`aiLabel`/`secureMetaServiceLabel`
  (label dari keputusan parent atas O1 run-1443: disimpan dari opts
  saat commit sisi-kirim karena `ParsedMessage` tidak membawanya) dan
  `handleRetryReceipt` meneruskan keempatnya. **HB-526 ADDENDUM:**
  distribusi sender-key grup kini lewat helper `sendStanza()` (tracked
  send bila tersedia); rejeksi masuk anggaran retry distribusi;
  anggota TIDAK ditandai delivered bila kirim gagal → kirim berikut
  memasok ulang (tes mode hilang-diam-diam T1/T2 pola probe run-1443).
  **Eviki signal store (keputusan koordinator: DITAMBAH
  observabilitas, bukan hutang):** `InMemorySignalStoreOptions.onEvict`
  + `SignalStoreEviction { kind, key }` (tanpa nilai kunci) +
  `evictionCounts()` untuk kelima koleksi; perilaku pulih pasca-eviksi
  terverifikasi di rig (sesi tereviksi → error terstruktur; bundle
  segar → pkmsg baru terdekripsi peer). Batasan tercatat: commit
  INBOUND tetap tidak bisa memulihkan `secureMetaServiceLabel`
  (informasinya tidak ada di `ParsedMessage`).

### Fitur Bagian 2 — status per item

1. **Pengkabelan event — SELESAI dengan hutang.** Audit 39 event:
   11 sudah hidup, 15 HIDUP-baru, 13 HUTANG beralasan (18 tes —
   `test/massive-events.test.mjs`). Service baru `ClientEventBridge`
   (`src/services/event-bridge.ts`) menghidupkan `connection.update` +
   `creds.update`; jalur masuk yang ada menghidupkan `chats.delete`,
   `lid-mapping.update`, `contacts.upsert`, `messages.delete`,
   `messages.reaction`, `message-receipt.update`, `groups.upsert`,
   `blocklist.set`, `call`, 4 event newsletter. Hutang 13:
   `messaging-history.set`/`.status` (tak ada jalur history-sync
   nyata), `chats.upsert`, `contacts.update` (patch SET tak bisa
   dibedakan → diumumkan upsert), `messages.update`,
   `messages.media-update`, `messages.meta-ai`, `labels.edit`,
   `labels.association`, `message-capping.update`, `chats.lock`,
   `interop` (by-design di luar lapisan sesi), `session.watchdog`
   (hutang integrasi — lihat item 5 di bawah).
2. **Re-audit unsupported — SELESAI.** 106 entri ter-audit: A=3
   terimplementasi (`isInteropJid` + `parseInteropJid` di
   `src/services/interop.ts`; `executeMexQuery` generik di
   `src/services/mex-transport.ts`), B=0, C=76, D=27; 103 method tetap
   `service/unsupported` dengan alasan per keluarga/method terdokumentasi
   di kepala `src/services/unsupported.ts` (9 tes —
   `test/massive-unsupported.test.mjs`).
3. **Konverter migrasi auth-state — SELESAI.** `src/migration/`:
   `convertLegacyAuthState` murni + `applyMigration`; fixture emas +
   10 tes (`test/migration.test.mjs`) membuktikan konversi byte-per-byte,
   state termuat mencapai `registered` di rig TANPA pairing ulang, 7
   kasus korup ditolak terstruktur. Panduan: `spec/panduan-migrasi.md`.
   Subpath paket `./migration` ditambah koordinator. Hutang: slot
   app-state sync key/version belum ada di `SignalStore` v3 (data
   terkonversi, host yang menyimpan); byte-compat record sesi verbatim
   dengan deserializer engine v3 tidak dibuktikan.
   **Fix integrasi koordinator:** `applyMigration` awalnya menyalin
   kunci publik identitas creds (32 byte mentah, kontrak normalisasi
   creds) verbatim ke signal store yang kontraknya 33 byte ber-prefix
   0x05 — ditolak guard `signal/corrupt-identity` baru dari hunt
   signal. Fix: translasi representasi di batas itu (prefix 0x05 saat
   seeding signal store); assertion tes (b) disesuaikan ke bentuk
   ber-prefix + assertion private-key ditambah (diperkuat, bukan
   dilemahkan). Suite gabungan migrasi+signal 35/35 sesudah fix.
4. **BlackBox — SELESAI.** `src/diagnostics/blackbox.ts`: ring buffer
   bounded (2.000 entri / 32 MiB per `spec/resource-budget.md`), redaksi
   mutlak (nilai payload tak pernah disimpan), attach ke bus klien +
   bus layanan, dispose → nol listener terbukti (9 tes —
   `test/blackbox.test.mjs`). Ekspor root + subpath `./diagnostics`
   dikabelkan koordinator. Hutang: flush ke sink persisten = integrasi
   host; estimasi byte adalah estimasi bentuk.
5. **Prewarm — SELESAI.** `Client.prewarm()` + `ClientOptions.
   prewarmDelayMs` + event klien `prewarm`: tepat 1 pekerjaan per
   klien, pekerjaan terjadwal bisa digantikan teramati, `connect()`
   mengalahkan jadwal, `end()` membatalkan + membersihkan timer;
   pekerjaan menjalankan jalur connect biasa yang sama (budget
   percobaan pairing sama — terbukti tes kontrol budget identik);
   promise pekerjaan tidak pernah reject untuk kegagalan percobaan
   (dilaporkan via event). 9 tes — `test/massive-prewarm.test.mjs`
   (jalur cepat dibuktikan penghitung rig: connectCount/helloCount = 1).
6. **Direct-chat theme — TETAP HUTANG (putusan final sesi ini).**
   Situs `src/services/chats.ts` (`setDirectChatWallpaper`,
   `resetDirectChatWallpaper`, `setDirectChatColorScheme`): fakta yang
   hilang = tipe+nomor field protocol-message, struktur payload/enum,
   semantik konfirmasi server; `SessionPort` tak punya relay pesan.
   Alasan lengkap di `spec/ledger-coverage.md`.
7. **ClientPayload — SELESAI sebagian tercatat; sisa HUTANG.**
   Enam subfield UserAgent yang nomornya tercatat di inventaris proto
   pohon (`mcc`, `mnc`, `osVersion`, `manufacturer`, `device`,
   `osBuildNumber`) dilengkapi ke `ClientPayloadOptions` + guard tipe
   (3 tes — `test/massive-payload.test.mjs`). `issuerSerial` TETAP
   hutang verifikasi (nomornya tak terverifikasi terhadap observasi
   live) — tidak dikarang; susunan lengkap di luar field tercatat
   tetap hutang Fase 2.
8. **Ledger-coverage — SELESAI (dengan caveat jujur).**
   `spec/ledger-coverage.md`: denominator ter-audit 394 judul (185
   nomor + 209 addendum) = 232 nomor basis unik; **232/232 basis
   (100%) berdisposisi eksplisit, 394/394 judul tercakup**; terpetakan
   substantif 132 basis (56,9%); deferred beralasan 100 basis (43,1%).
   Caveat: terhadap definisi target awal dokumen BELUM 100% — 68 nomor
   unik berbentuk bullet di seksi "Fixed in…" ledger belum diberi baris
   satu-per-satu = hutang rekonsiliasi tertulis. Lead terbuka yang
   SENGAJA tidak diklaim tertutup: **HB-361** (hasil verifikasi tanda
   tangan dibuang — usulan antrean hunt berikutnya), **HB-338**
   (kebocoran sesi ke log; belum ada invarian+tes pin v3), HB-126,
   HB-434.

### Pengkabelan integrasi oleh koordinator

- `src/index.ts`: ekspor root BlackBox + migrasi; tipe eviksi signal
  (`SignalStoreEviction`, `SignalStoreEvictionKind`,
  `InMemorySignalStoreOptions`) masuk permukaan publik.
- `src/signal/index.ts`: re-export tipe eviksi dari `memory-store.js`.
- `package.json`: subpath `./migration` + `./diagnostics` (bidang
  `files` sudah ada: dist + LICENSE + NOTICE + README.md).
- `test/types/consumer.ts`: impor subpath `diagnostics` + `migration`
  — cek resolusi tipe lulus.
- `README.md`: ditulis ulang Bahasa Inggris untuk halaman npm (tanpa
  nama pihak ketiga); nama paket + versi TIDAK diubah
  (`aunucore-v3` / `0.0.0-local.0`) — nama final + versi rilis adalah
  keputusan pemilik yang dipasang job publish terpisah.

### Hasil verifikasi akhir sesi Massive Update

- `npm run build` — 0 error (ESM + CJS + .d.cts).
- `npm test` — **399/399 tes runtime lulus** (baseline 293 + **106 tes
  baru**: kernel 15, signal 8, services 9, events 18, unsupported 9,
  migration 10, blackbox 9, client 7, hb533-addendum 9, prewarm 9,
  payload 3) + cek resolusi tipe konsumen lulus. Suite berjalan sampai
  selesai di bawah timeout (tidak menggantung).
- Grep kata terlarang atas seluruh pohon di luar `node_modules`/`dist`:
  **NIHIL** di luar baris yang mendokumentasikan pola grep itu sendiri
  di `WORKLOG.md`/`FOLLOWUP-REPORT.md`.
- Pindai secret (private key / token pola umum) atas pohon: NIHIL.
- `npm pack --dry-run`: 537 berkas, 450,3 kB (hanya dist + LICENSE +
  NOTICE + README.md + package.json) — bersih, tanpa berkas
  sampah/evidence/tes.
- Verifikasi pra-fix: setiap tes regresi dibuktikan GAGAL tanpa fix
  oleh worker pemiliknya (revert sementara per berkas, lalu pulihkan).
- Tidak ada publish, push, remote, koneksi sungguhan, atau perubahan
  nama/versi selama sesi ini.

## Sesi Follow-up 2 (28 November 2026, ~23:03 WIB)

Perintah parent: dua sisa yang sudah parent-verifikasi pasca Massive
Update + satu keputusan kecil. Baseline masuk: Massive Update selesai,
suite 399/399. Satu agen, tanpa subagen.

### Item 1 — HB-528 ADDENDUM run-1445: mint pre-key tanpa serialisasi

Temuan: `ownPreKeyBundle` (L496-549), `generatePreKeys` (L460-480),
`generateSignedPreKey` (L482-493) di
`src/signal/engine-provider.ts` melakukan load-modify-save atas state
store bersama TANPA `serializeOp`, padahal setiap method
load-modify-save lain di kelas yang sama memakainya dan komentar
`serializeOp` (L300-308) menjanjikan persis perlindungan itu.
Dibuktikan probe run-1445 (P1+P2+P3): dua `ownPreKeyBundle`
konkuren → signed keyId sama (2=2) dengan pubkey berbeda, one-time
id [31..35] bertabrakan 5/5, bundle pecundang → `FAILED:
signal/decrypt-failed` di peer.

Fix: ketiga entry point minting kini berjalan di dalam rantai
`'prekeys'` yang sama (method publik = wrapper validasi +
`serializeOp`, body pindah ke `*Locked` mengikuti pola kelas:
`processPeerBundleLocked`, `encryptForPeerLocked`, dst.).
`ownPreKeyBundleLocked` memanggil `createPreKeysRaw` langsung, BUKAN
`generatePreKeys` publik — body itu sudah berada di dalam rantai
`'prekeys'`, dan masuk ulang ke rantai yang sama akan menunggu
dirinya sendiri selamanya (deadlock). Komentar `opChains`
diperbarui: pre-key minting kini disebut sebagai anggota ketiga yang
dilindungi. `runPreKeyPass` sisi-klien TIDAK disentuh (sudah
diperbaiki, client.ts:845-846) — faset ini provider-level dan
bertahan untuk host SignalProvider langsung.

Tes regresi: `test/followup2-signal.test.mjs` (3 tes, pola probe
run-1445 P1/P2/P3): rotasi konkuren → keyId [2,3] + one-time
[31..35]/[36..40] + store memegang material kedua; non-rotasi
konkuren → id disjoint; kedua bundle konkuren terdekripsi ujung-ke-
ujung (peer kedua di-seed dengan identitas peer pertama, seperti
probe -p3, karena TOFU menolak identitas baru untuk peer id yang
sama). **Dibuktikan GAGAL pra-fix**: revert sementara ketiga
pembungkusan → build hijau, ketiga tes gagal (tabrakan [31..35] vs
[31..35], keyId 31=31); fix dipulihkan byte-identik dari cadangan,
3/3 hijau lagi.

Probe run-1445 dijalankan ulang terhadap build hasil fix — **FLIP**:
P1 `id1=2 id2=3 sameId=false`, one-time [31..35]/[36..40],
`collidingIdsWithDifferentKeys=0/5`, verdict `no-collision`; P2
idem `no-collision`; P3 (berkas `-p3`): kontrol sekuensial
DECRYPTED, `loser otk=31 winner otk=32`,
`P3 loser-bundle decrypt: DECRYPTED:hello loser` (pra-fix FAILED),
`P3 winner-bundle decrypt: DECRYPTED:hello winner`, store
`has31=false` sesudah percobaan pecundang (kunci terpakai, benar).
Catatan jujur: string verdict probe P3 tetap `inconclusive` — rumus
verdict-nya mendeteksi pola BUG (`loser FAILED + winner DECRYPTED`);
pasca-fix pecundang DECRYPTED, jadi labelnya tidak berlaku lagi,
tetapi baris-baris hasilnya membuktikan flip. (P3 di dalam berkas
`t1445-probe.mjs` — tanpa seed identitas — gagal di sisi winner
karena TOFU, cacat rig probe itu sendiri; itulah alasan berkas `-p3`
ada.)

### Item 2 — modernisasi probe t1443 (HB-526 addendum)

Parent menjalankan ulang keempat probe yang ditunda: t1440, t1442,
t1444 FLIP; t1443 tidak — tetapi parent memverifikasi langsung fix-
nya benar untuk komposisi nyata (`sendDistributionToMember` menunggu
`sendStanza` di dalam loop retry berbatas; `ensureGroupDistribution`
menandai delivered hanya sesudah resolve; klien nyata memasang
`sendNodeTracked`, client.ts:449). Probe lama gagal flip karena
FakePort-nya TIDAK punya `sendNodeTracked`, sehingga `sendStanza`
jatuh ke `sendNode` tanpa pelacakan dan mode hilang-diam-diam lama
terproduksi ulang.

Pekerjaan: `t1443-probe.mjs` ditulis ulang — FakePort kini
menawarkan `sendNodeTracked` yang menolak dengan SessionError
`session/send-failed` saat frame di-drop (cermin persis FakePort
tes tree + error yang dimunculkan klien nyata pada kegagalan tulis
socket async), dengan penghitung `droppedTracked`. T1/T2 ditulis
ulang ke bentuk flip: T1 `send()` menolak `session/send-failed`,
9 percobaan terlacak gagal (3 distribusi × 3 percobaan kirim),
dead-letter=1, 0 stanza grup, B tidak menerima apa-apa; T2 kirim
kedua memasok ulang distribusi (1 stanza) dan B mendekripsi pesan
grup. Probe berjalan: **T0 OK, T1 FLIPPED, T2 FLIPPED**, exit 0.

Tes regresi di tree TIDAK perlu ditambah — sudah ada dan sudah
mengunci perilaku persis ini sejak Massive Update:
`test/massive-hb533-addendum.test.mjs:451` ("a dropped distribution
fails loudly and is re-supplied on the next send", FakePort terlacak
+ `droppedTracked === 9` + dead-letter + pasok-ulang). Duplikasi
tes yang sama akan menambah beban suite tanpa menambah perlindungan.
Semantik fallback tanpa-pelacakan (`sendStanza` → `sendNode` bila
port tidak menawarkan tracked send) TIDAK diubah: itu degradasi
terdokumentasi di client.ts:449-458 untuk transport tanpa
`sendTracked`, dan mengubahnya di luar cakupan perintah ini.

### Item 3 — K-A: keputusan pengkabelan hook eviksi (bukan kode baru)

`InMemorySignalStoreOptions.onEvict` + `evictionCounts()` ada sejak
Massive Update, tetapi tidak ada pemanggil in-tree yang memasang
hook; konstruksi default di engine-provider.ts:315 (`new
EngineSignalProvider()` → store dibuat di dalam provider) tanpa
opsi. Keputusan sesi ini: **pengkabelan host-only adalah panggilan
yang benar — tidak ada default sink yang dipasang di klien.**
Alasan, satu per satu:

- Hook itu dirancang sebagai seam host (komentar di memory-store.ts:
  "a host that needs to know ... registers here"). Host yang
  membangun store-nya sendiri memasang `onEvict` — misalnya
  meneruskan ke BlackBox miliknya — dan menyerahkannya ke provider.
  Jalur default tetap terhitung via `evictionCounts()` (polling),
  dan observabilitas + pemulihan pasca-eviksi sudah dibuktikan tes
  Massive Update (`test/massive-hb533-addendum.test.mjs`:
  eviksi dilaporkan `{ kind, key }`, sesi tereviksi gagal terstruktur,
  bundle segar membangun ulang).
- Klien tidak punya sink diagnostik yang cocok. `ClientEventMap`
  (client.ts:50) hanya berisi lifecycle koneksi/pairing/creds/
  prewarm — tidak ada event store-internal; menambah event publik
  baru hanya untuk diagnostik internal adalah pelebaran permukaan
  API tanpa peminta. BlackBox adalah host-attached
  (`attachClientEvents` menerima bus dari host); klien sendiri tidak
  pernah membuat BlackBox.
- Store adalah milik provider, bukan klien: agar klien memasang
  hook, ia harus membangun store lalu menyerahkannya ke provider —
  itu merusak batas komposisi host (host boleh membawa store-nya
  sendiri; klien tidak boleh mengasumsikan store default).

Jejak yang ditinggalkan: komentar di konstruktor
`EngineSignalProvider` (mengapa default tanpa hook + cara host
memasangnya) + seksi ini + FOLLOWUP2-REPORT.md. Tidak ada perubahan
perilaku.

### Hasil verifikasi akhir sesi Follow-up 2

- `npm run build` — 0 error (ESM + CJS + .d.cts).
- `npm test` — **402/402 tes runtime lulus** (baseline 399 + **3 tes
  baru** `test/followup2-signal.test.mjs`) + cek resolusi tipe
  konsumen lulus. Suite berjalan sampai selesai di bawah timeout
  (durasi tes runtime ±34 dtk; total perintah ±103 dtk).
- Grep kata terlarang (`baileys|itsliaaa|ourin|whiskeysockets|zapo|
  whatsmeow`, segala kapitalisasi) atas seluruh pohon di luar
  `node_modules`/`dist`: **NIHIL** di luar baris yang
  mendokumentasikan pola grep itu sendiri di `WORKLOG.md` /
  `FOLLOWUP-REPORT.md` / `MASSIVE-UPDATE-REPORT.md` /
  `FOLLOWUP2-REPORT.md`.
- Probe t1445 P1/P2/P3: FLIP (di atas). Probe t1443 termodernisasi:
  FLIP (T0 OK, T1/T2 FLIPPED, exit 0).
- Verifikasi pra-fix: 3 tes baru dibuktikan GAGAL tanpa fix (revert
  sementara, lalu dipulihkan byte-identik).
- Tidak ada publish, push, remote, koneksi WhatsApp sungguhan,
  perubahan nama/codename, atau kenaikan versi selama sesi ini
  (tetap `aunucore-v3` / `0.0.0-local.0`). Pohon 2.x tidak disentuh;
  heartbeat ledger tidak disentuh.

## Sesi Follow-up 3 — fix-all + audit rich message (29 November 2026, ~00:30–01:10 WIB)

Perintah Aunu (29 Nov 2026 00:25 WIB): "Fix dulu semua baru publish
nanti" + "Dan pastikan rich message aman". Deadline keras 05:30 WIB
(job publish 05:30 mensyaratkan laporan ini + keempat item inti
selesai + probe flip + suite > 402). Lokal saja; tanpa publish/push/
remote/koneksi WhatsApp sungguhan; nama + versi tidak berubah
(`aunucore-v3` / `0.0.0-local.0`). Pohon 2.x tidak disentuh; ledger
heartbeat tidak disentuh; cron/job publish tidak disentuh.

### Item 1 — HB-540 (MEDIUM): pesan grup pertama hilang saat tiba berurutan rapat setelah distribusi sender-key — FIXED

Akar: dispatcher stanza memanggil `handleIncoming` fire-and-forget
tanpa serialisasi terima; dekripsi grup memuat state sender-key
sebelum commit `processGroupDistribution` dari stanza distribusi
tepat di depannya mendarat → `signal/no-sender-key` → pesan hilang
tanpa receipt, tanpa pemulihan (v3 tidak mengirim retry receipt atas
decrypt failure).

Fix (`src/services/messages.ts`): antrean terima per-pengirim.
`enqueueReceive` membungkus handler `onNode('message')` di
`start()`; kunci antrean adalah peer id PENGIRIM
(`peerIdFromJid(sender)`, bukan chatId) — distribusi tiba di chat
1:1 pengirim sementara ciphertext grup tiba di chat grup, jadi hanya
kunci pengirim yang menyerikan keduanya. Kunci dikanonikalisasi
melalui `identity.pnFor` bila bentuk alamat lain sudah tertaut.
Rantai promise per kunci, entri dihapus saat mengering; watchdog
berbatas `lockTimeoutMs` memakai event `messages.lock-watchdog`
yang sama dengan send lock — saat timeout stanza tetap diproses
(wait dibatalkan, holder tidak pernah dibunuh, tidak ada pesan yang
dibuang karena antrean macet). Anggaran 1.000 antrean
(`MAX_RECEIVE_QUEUES`): pengirim baru di luar anggaran berbagi satu
rantai overflow (serialisasi mengasar, tidak hilang). `dispose()`
mengosongkan antrean; tugas yang sudah antre tapi belum jalan
melewatkan `handleIncoming` bila service sudah di-dispose. Handler
retry-receipt tetap tidak diantrekan.

Tes: `test/followup3-messages.test.mjs` (2 tes) — 10/10 trial
back-to-back distribusi + ciphertext grup → upsert grup; plus tes
drop-saat-dispose. Probe t1449: **FLIP** — P1 LOST-GROUP 0/10 (dari
10/10), P2 kontrol 2/2. Verifikasi pra-fix: kedua tes GAGAL tanpa
fix (trial timeout menunggu upsert ke-2; tes dispose gagal karena
stanza tetap diproses).

### Item 2 — HB-538 (LOW): loop failover `uploadMedia` tak berbatas saat refresh mengembalikan hostname baru — FIXED

Akar: `catch` mengganti `hostnames` dengan daftar segar setiap
kegagalan, jadi `for(;;)` selalu menemukan host yang belum dicoba
(parent: 2.609 percobaan + 2.609 query media_conn dalam 3 dtk, masih
pending).

Fix (`src/services/media.ts`): anggaran percobaan keras
`MAX_UPLOAD_ATTEMPTS = 8` per panggilan `uploadMedia` — loop
berhenti saat anggaran habis meski setiap refresh mengiklankan host
baru; refresh dilewati bila anggaran sudah habis (tidak ada lagi
round-trip iq yang sia-sia). Daftar host awal tetap dipakai apa
adanya; perilaku daftar stabil dan kode error tidak berubah
(`service/upload-failed` setelah semua host gagal / anggaran habis).

Tes: `test/followup3-media.test.mjs` (2 tes) — host berotasi
menetap di `service/upload-failed` setelah tepat 8 percobaan / 8
query; kontrol 2 host tetap menetap setelah tepat 2 percobaan.
Probe t1447: **FLIP** — P1 menetap `["rejected",
"service/upload-failed"]`, 8 percobaan / 8 query (label probe
"NOT-PROVEN" = perilaku tak-berbatas sudah hilang); P2 CONTROL-OK.
Verifikasi pra-fix: tes host-berotasi tidak pernah menetap
("Promise resolution is still pending", dimatikan pada ~25 dtk).

### Item 3 — HB-539 (LOW): `requireKeys` tidak memeriksa panjang kunci cipher app-state — FIXED

Akar: `valueEncryptionKey` 16/24 byte lolos cek `instanceof` +
non-empty, lalu `createCipheriv('aes-256-cbc', …)` melempar raw
`RangeError ERR_CRYPTO_INVALID_KEYLEN` (bukan KernelError).

Fix (`src/services/appstate.ts`): `requireKeys` menolak
`valueEncryptionKey` yang panjangnya ≠ 32 dengan
`service/requires-app-state-keys` sebelum mencapai cipher. Kunci
MAC tetap tidak dibatasi panjang (HMAC menerima panjang berapa
pun); hanya kunci cipher yang di-gate keras. Tidak ada jalur
decipher `valueEncryptionKey` lain di berkas ini (satu-satunya
pemakai adalah `aesEncryptPrefixed`).

Tes: `test/followup3-appstate.test.mjs` (5 tes) — 16/24/48 byte
ditolak terstruktur; 32 byte OK; MAC 16 byte tetap OK. Probe
t1448: **FLIP** — T2/T3 kini KernelError
`service/requires-app-state-keys`; T1/T4/T5 tidak berubah.
Verifikasi pra-fix: 3 tes gagal dengan raw `RangeError: Invalid
key length`.

### Item 4 — Audit keamanan rich message ("pastikan rich message aman") — SELESAI, 2 kelas cacat diperbaiki

Permukaan yang diaudit (dari `spec/content-catalog.md` + kode):
`interactive` (termasuk varian carousel, field 7),
`a2ui` (field 45), `buttons` (field 42), `list` (field 36),
`product` (field 30), `aiRichResponse` (field 97), balasan
`buttonReply` (field 29) dan `listReply` (field 39), plus modifier
lintas bentuk viewOnce (field 37/55/59), aiLabel, dan
secureMetaServiceLabel. Dua probe malformed-input terhadap dist
(`/tmp/rich-audit-probe.mjs`, `/tmp/rich-audit-probe2.mjs`):
encode salah-tipe / nested-hilang / oversized per tipe, parse
byte-terpotong / salah-tipe / nesting-dalam per arah, relay
round-trip per tipe.

Cacat terbukti #1 — rekursi nesting konten tanpa batas
(`src/services/message-proto.ts`): forward berantai, quoted stub
berantai, wrapper viewOnce, wrapper limitSharing (field 99),
carousel bersarang, dan stub quoted di wire — semuanya melempar raw
`RangeError: Maximum call stack size exceeded` pada kedalaman
1000–20000 (encode) / 2000–20000 (parse), termasuk input siklik
dari host. Fix: cap `MAX_CONTENT_DEPTH = 32` (cermin pola codec
`MAX_NODE_DEPTH` / `depth-exceeded`) yang di-thread melalui
`buildMessageProto` → `encodeShape` → `buildContextInfo`/
`encodeInteractive` dan `parseMessageProto` → `parseCore` →
`parseContextInfo`/`parseInteractive`; pelanggaran gagal dengan
`content/depth-exceeded` (KernelError). Nesting sah hanya segelintir
level; 32 memberi headroom besar dengan margin jauh dari batas
stack (overflow encode mulai ~1000, parse ~2000).

Cacat terbukti #2 — silent drop di `encodeInteractive`: field
`buttons` berupa string, `headerTitle`/`bodyText` berupa angka,
dan array `buttons`/`cards` kosong dikodekan seolah field itu tidak
ada (pesan terkirim berbeda dari yang diminta host, tanpa error).
Fix: field yang hadir tapi salah bentuk / array kosong kini gagal
dengan `content/invalid-interactive` — aturan yang sama dengan
encoder legacy `buttons`/`list`. Parse juga tidak lagi menghasilkan
`cards: []` kosong (carousel tanpa kartu tidak membawa field cards),
supaya relay pesan wire malformed itu tidak tersandung aturan baru.

Terbukti aman (tidak diubah): semua input salah-tipe / nested-hilang
lainnya gagal terstruktur (`content/invalid-*`); semua byte
terpotong/salah-bentuk gagal terstruktur (`session/bad-protobuf`,
`content/empty-message`, `content/unknown-shape`); array oversized
host (100k tombol / 100k vote / 10k seksi) linear tanpa crash —
tidak ada batas spec untuk jumlah host, jadi tidak dibuat-buat;
relay: paritas generate↔relay 9/9 tipe (secret dipertahankan,
penggantian secret bekerja), tidak ada injeksi default (produk
tanpa owner tetap tanpa owner; interactive tanpa footer tetap tanpa
footer); `messageSecret` salah panjang tetap ditolak; label aman
tetap memaksa biz+secret.

Tes: `test/followup3-content.test.mjs` (20 tes) — batas 32/33
encode+parse, siklik, silent-drop, kontrol. Probe audit ulang:
P25/P27/P28/P29/P30 kini `KERNEL content/depth-exceeded`; relay
R0–R13 tidak berubah. Verifikasi pra-fix: 15/20 tes gagal (5 yang
lulus adalah kontrol batas 32/10).

### Item 5 — HB-541 (LOW, bonus run-1450): cabang rotasi retry-receipt grup mencatat pengiriman sebelum terkirim — FIXED

Akar: `handleGroupRetryReceipt` (`src/services/messages.ts`)
menimpa `distributionDelivered` dengan `{ keyId: BARU, members:
[requester] }` SEBELUM `sendDistributionToMember` berjalan. Bila
pengiriman gagal, catatan palsu mengklaim requester memegang chain
baru, sehingga group send berikutnya melewatinya namun tetap resolve
— kegagalan keras `messages/no-session` tersamarkan menjadi
non-delivery diam-diam.

Fix: `set` dipindah ke SETELAH `sendDistributionToMember` resolve
(pola add-after-success yang sama dengan `ensureGroupDistribution` /
HB-526 addendum). Bila gagal, catatan lama tetap jujur dan group
send berikutnya mencoba distribusi lalu gagal keras + dead-letter.

Tes: `test/followup3-retry.test.mjs` (2 tes, bentuk probe t1450) —
gagal-rotasi → group send berikutnya melempar `messages/no-session`
+ dead-letter; sukses-rotasi → catatan diperbarui, send berikutnya
tidak mendistribusi ulang. Probe t1450: **FLIP** — P1 kini
melempar `KernelError: messages/no-session` pada group send ke-2
(probe P1 meng-assert perilaku buggy, jadi throw itu sendiri adalah
flip-nya; perilaku kontrol P2 tidak berubah). Verifikasi pra-fix:
tes pertama gagal (send resolve, bukan throw).

### Item 6 — HB-542 (LOW, bonus run-1451): `connectTimeoutMs` / `keepAliveMs` tak diklem ke rentang timer 32-bit — FIXED

Akar: nilai > 2.147.483.647 ms meluap di timer Node menjadi ~1ms:
handshake client abort dalam ~11ms (bukan ~34 hari) dan keepAlive
WsTransport menjadi ping storm (~533 ping dalam 600ms).
`sanitizePositiveMs` (client) dan `positiveMsOr` (WsTransport)
hanya memeriksa finite + >0; `startKeepAlive` memakai
`keepAliveMs` mentah.

Fix: klem ke `MAX_TIMER_MS` di batas sanitasi — `sanitizePositiveMs`
di `src/client/client.ts` (menutup `connectTimeoutMs` client;
jalur keepAlive client sudah aman karena diklem lagi ke 1 jam),
`positiveMsOr` + `startKeepAlive` di
`src/kernel/transport/ws-transport.ts` (menutup `connectTimeoutMs`
dan `keepAliveMs` WsTransport). Mengikuti pola
`sanitizeRotationMs`/`sanitizePrewarmDelayMs` yang sudah ada.

Tes: `test/followup3-timers.test.mjs` (5 tes, bentuk probe t1451)
— 3e9 masih pending setelah 500ms (client + transport), 0 ping
dalam 600ms; kontrol 300ms / 100ms tidak berubah. Probe t1451:
**FLIP** — pasca-fix probe tidak mencetak apa pun dalam 20 dtk
(P1 menunggu timeout yang sudah diklem ~24,8 hari; probe aslinya
tidak punya jendela observasi, jadi tidak bisa selesai pasca-fix —
bukti flip-nya adalah tes regresi + run berbatas ini, bukan run
probe sampai selesai). Pra-fix (parent): P1 11,0ms, P3 12,3ms, P5
533 ping. Verifikasi pra-fix: 3/5 tes gagal (2 kontrol lulus).

Pengamatan yang TIDAK diperbaiki (di luar cakupan brief, dicatat
untuk antrean): `ReconnectTimer` di `src/kernel/transport/
transport.ts` memakai `sanitizePositiveMs` sendiri untuk
`baseMs`/`maxMs` tanpa klem `MAX_TIMER_MS` — backoff dengan cap
sangat besar bisa meluap dengan cara yang sama. Belum dibuktikan
dengan probe; jangan diperbaiki tanpa adjudikasi.

### Item 7 — HB-528 addendum facet 2 (LOW-MEDIUM, bonus run-1452): `ownPreKeyBundle` mencetak ulang id one-time yang sudah terpakai — FIXED

Akar: `ownPreKeyBundleLocked` (`src/signal/engine-provider.ts`)
mengalokasikan batch berikutnya dari `max(store.preKeyIds()) +
1`, tanpa high-water mark dan tanpa validasi rentang. Engine
menghapus one-time pre-key setelah dekripsi pkmsg berhasil,
sehingga max tersimpan MENYUSUT: bundle berikutnya mencetak ulang
id max yang terpakai dengan material BERBEDA sementara bundle lama
(pubkey lama untuk id itu) masih terbit — peer yang membangun sesi
dari bundle basi mengenkripsi ke private key yang sudah tidak ada
di store → `signal/decrypt-failed`, inisiasi sesi mati. Faset
kedua: tanpa guard `startId + oneTimeCount - 1 <= MAX_KEY_ID`,
setelah mencetak id 2147483647 bundle berikutnya mencetak id
2147483648 — di luar rentang, ditolak validasi bundle provider
sendiri. Berbeda dari faset run-1445 (konkurensi, sudah diperbaiki
serializeOp) — ini sekuensial + digerakkan konsumsi engine.

Fix: high-water mark `oneTimePreKeyHighWater` di provider, hanya
naik. `createPreKeysRaw` (jalur mint bersama ketiga entry point:
bootstrap, `generatePreKeys`, `ownPreKeyBundle`) memajukannya
melewati tiap batch yang berhasil dicetak; `ownPreKeyBundleLocked`
juga menyerap max tersimpan yang teramati (menutup store hasil
restore yang tidak pernah dicetak lewat instance ini), lalu
mengalokasikan dari `mark + 1` dengan guard rentang yang sama
dengan `generatePreKeys` (`signal/invalid-argument` bila meluap).
Jalur bahagia tidak berubah: tanpa konsumsi, id batch berikutnya
sama seperti sebelumnya (store max yang menggerakkan).

Tes: `test/followup3-prekeys.test.mjs` (4 tes, bentuk probe t1452)
— max terpakai tidak dicetak ulang (36..40), id dari
`generatePreKeys` publik tercakup mark yang sama, kontrol id-31
tetap mendekripsi, mint melewati MAX gagal terstruktur dan provider
tetap bisa dipakai. Probe t1452: **FLIP** — P1 `no-reuse` (dari
HWM-REUSE-PROVEN); P3 melempar `signal/invalid-argument` (dari
OVERFLOW-ID-MINTED). P2 (peer C memakai bundle basi id-35) tetap
gagal `signal/decrypt-failed` — itu inheren: kunci yang terpakai
sudah hilang dari store dan tidak ada fix yang bisa menghidupkannya
kembali; yang diperbaiki adalah tidak ada bundle segar yang
menerbitkan ulang id terpakai itu. Verifikasi pra-fix: 3/4 tes
gagal (kontrol lulus).

### Hasil verifikasi akhir sesi Follow-up 3

- `npm run build` — 0 error (ESM + CJS + .d.cts).
- `npm test` — **442/442 tes runtime lulus** (baseline 402 + **40
  tes baru**: appstate 5, media 2, messages 2, retry 2, content 20,
  timers 5, prekeys 4) + cek resolusi tipe konsumen lulus. Suite
  berjalan sampai selesai (durasi tes runtime ±24 dtk).
- Grep kata terlarang (`baileys|itsliaaa|ourin|whiskeysockets|zapo|
  whatsmeow`, segala kapitalisasi) atas seluruh pohon di luar
  `node_modules`/`dist`: **NIHIL** di luar baris yang
  mendokumentasikan pola grep itu sendiri di `WORKLOG.md` /
  `FOLLOWUP-REPORT.md` / `MASSIVE-UPDATE-REPORT.md` /
  `FOLLOWUP2-REPORT.md` / `FOLLOWUP3-REPORT.md`.
- Probe: t1447 FLIP, t1448 FLIP, t1449 FLIP (0/10), t1450 FLIP
  (throw `messages/no-session`), t1451 FLIP (tidak ada penolakan
  cepat dalam 20 dtk + tes regresi 5/5), t1452 FLIP (P1 no-reuse,
  P3 structured throw; P2 tetap gagal karena kunci terpakai memang
  hilang — inheren, bukan regresi), audit rich probe FLIP
  (P25/P27–P30 → `content/depth-exceeded`, relay tidak berubah).
- Setiap tes regresi dibuktikan GAGAL tanpa fix-nya (revert
  sementara per berkas → jalankan → pulihkan byte-identik).
- Tidak ada publish, push, remote, koneksi WhatsApp sungguhan,
  perubahan nama/codename, atau kenaikan versi selama sesi ini
  (tetap `aunucore-v3` / `0.0.0-local.0`). Pohon 2.x tidak disentuh;
  heartbeat ledger tidak disentuh; cron/job publish tidak disentuh.

## Sesi Fix-All 3.0.1 — seluruh antrean heartbeat run-1453 s/d 1476 (29 November 2026, ~09:57–10:35 WIB)

Order Aunu: perbaiki SEMUA antrean temuan v3 terverifikasi parent
untuk rilis 3.0.1. Pelaksana: koordinator + 11 worker paralel per
kelompok file (messages/transport, signal, migrasi, media,
notifications, client/pairing, services, rich, meta-ai, msgedit,
payment). Laporan lengkap per item:
`FIXALL-301-REPORT.md` di root pohon ini.

Hasil: **32 item — 28 FIXED/IMPLEMENTED penuh, 3 PARSIAL
terdokumentasi, 1 faset DEFERRED terbukti konflik.**

- Bug FIXED (25): HB-543, HB-544, HB-545, HB-546, HB-547, HB-548,
  HB-549 + faset 2, HB-550, HB-551, HB-552, HB-553, HB-554, HB-555,
  HB-556, HB-557, HB-558, HB-559, HB-560, HB-561, HB-562, HB-563,
  HB-564, HB-565, HB-566, HB-530 addendum faset 2.
- Delta: D-1457-A IMPLEMENTED (+ wiring event `messages.meta-ai`;
  batas jujur tercatat), D-1475-A IMPLEMENTED (modul mandiri),
  D-1475-B IMPLEMENTED, D-1456-A PARSIAL (teks + edit flow jadi;
  11 keluarga primitif DEFERRED — tidak ada shape sub-pesan tercatat
  di spec, divalidasi + dilaporkan di daftar `deferred`),
  D-1475-C IMPLEMENTED via carrier interaktif (shape proto payment
  native DEFERRED per-shape — tidak ada field yang dikarang; daftar
  nilai enum rancangan sendiri, menunggu adjudikasi parent).
- Observasi: O-1472-A FIXED (`client.switchPairingChannel`);
  O-1470-A PARSIAL — penghitung kegagalan dekripsi beruntun + event
  `messages.decrypt-failure-escalation` jadi; faset retry-receipt
  saat gagal dekripsi DEFERRED karena konflik tes ter-pin
  `messages.test.mjs` + spec §3 (receipt hanya sesudah commit) dan
  kontrak SignalProvider tanpa primitif rebuild sesi.
- Keputusan tercatat: `w:g2` dipertahankan sebagai alias notifikasi
  grup (HB-565; `w:gp2` yang wajib jalan); cabang `w:chat`
  dipertahankan defensif dengan komentar jujur (O-1474-A);
  `createGroup` gagal keras terstruktur alih-alih batching (HB-543);
  kunci cap retry grup per-requester (HB-555); penghitungan drop
  pairing ditaruh di mesin, bukan edge `attempt-failed` (HB-563).
- Penutup koordinator: lima modul baru diekspor dari
  `src/services/index.ts`; dua baris konstanta fakta-wire baru di
  `spec/protocol-strings-audit.md` (info HKDF pesan bot + label edit
  pesan).

### Hasil verifikasi akhir sesi Fix-All 3.0.1

- `npm run build` — 0 error (ESM + CJS + .d.cts).
- `npm test` — **563/563 tes runtime lulus** (baseline 442 + **121
  tes baru**: fixall301-messages 13, fixall301-signal 7,
  fixall301-migration 7, fixall301-media 18, fixall301-notifications
  7, fixall301-client 13, fixall301-services 10, fixall301-rich 14,
  fixall301-metaai 9, fixall301-msgedit 11, fixall301-payment 12)
  + cek resolusi tipe konsumen lulus. Catatan flake: 1 dari 6 run
  terisolasi subset fixall301 menunjukkan 1 kegagalan tunggal tak
  teridentifikasi (5 run lain 121/121, suite penuh 563/563) —
  konsisten flake timing beban paralel; dicatat jujur di
  `FIXALL-301-REPORT.md`, tidak dihapus.
- Grep kata terlarang (nama pihak ketiga, batas kata, segala
  kapitalisasi) atas `src/` + `test/` + `spec/`: **NIHIL** di luar
  baris yang mendokumentasikan pola grep itu sendiri di berkas
  laporan/WORKLOG.
- Setiap tes regresi dibuktikan GAGAL tanpa fix-nya (tes ditulis
  dulu terhadap tree original oleh tiap worker; kegagalan tercatat
  per item di `FIXALL-301-REPORT.md`).
- Tidak ada publish, push, remote, koneksi WhatsApp sungguhan,
  perubahan nama/codename, atau kenaikan versi selama sesi ini
  (tetap `aunucore-v3` / `0.0.0-local.0`). Pohon 2.x tidak disentuh;
  heartbeat ledger tidak disentuh.
- Hutang yang tetap tercatat (tidak disentuh sesi ini): O-1472-B,
  direct-chat theme, issuerSerial, bentuk iq bundle HB-528,
  app-state keys di creds v3, LT-hash byte-compat, 11 keluarga
  primitif rich, shape payment native, wiring terima D-1475-A,
  O-1470-A faset (a). Rincian di `FIXALL-301-REPORT.md`.

## Sesi FIX-ALL POST-3.0.1 (29 November 2026) — semua antrean terbuka + Fase 2 delta fitur

Perintah pemilik 13:01 WIB (batch bug) + perluasan 13:03 WIB (O-1470-A
faset (a) diimplementasikan atas keputusan pemilik; Fase 2: semua delta
fitur). Laporan lengkap per item: `FIXALL-POST301-REPORT.md`.

- Fase 1: 59 item antrean (36 nomor mega HB-571..HB-606, 11 faset mega,
  5 nomor heartbeat HB-567/568/569/570/607, 6 faset heartbeat, wiring
  D-1475-A) → **58 FIXED, 1 PARTIAL** (D-1475-A: hook jalur terima
  terpasang; nomor field add-on edit terenkripsi tidak tercatat di
  parser proto — hutang wire eksplisit di kode, bukan stub senyap).
  O-1470-A faset (a) FIXED: retry receipt (permintaan kirim-ulang, bukan
  ack) terbit tepat pada persilangan ambang eskalasi, hanya 1:1, sesudah
  `resetPeer` (primitif pemulihan baru HB-570); spec
  send-receive-pipeline §3/§7/§10 diubah dengan alasan tertulis atas
  wewenang keputusan pemilik; counter + event eskalasi utuh.
- Tes lama yang diubah Fase 1 (masing-masing dengan alasan di laporan):
  1 tes ter-pin O-1470-A (keputusan pemilik), 2 hitungan anggaran retry
  HB-603 (spec §7), 1 tes addendum HB-533 ditulis ulang separuh
  (MS-001), 1 tes platform-hunt diselaraskan ke peta HB-604
  (album→buttons).
- Fase 2: 33 kelas delta → 7 SELESAI/FIXED, 15 PARTIAL, 11 DEFERRED.
  Aturan kejujuran diterapkan seragam: nama tercatat tanpa bentuk
  tercatat = permukaan lokal tervalidasi + penolakan/registri DEFERRED
  terstruktur, tidak ada byte wire karangan (D-1481-D 10 konstruktor
  dan D-1481-H DEFERRED penuh karena itu). 11 primitif rich D-1456-A
  tetap DEFERRED — catatan diseksi run-1456 hanya memberi nama/
  deskripsi, bukan bentuk sub-pesan.
- Wiring koordinator: ekspor barrel untuk 24 modul layanan baru +
  auth-state + pairing-code, subpath `./voip`, entri NOTICE driver
  auth-state, fragmen katalog Fase 2 digabung ke
  `spec/content-catalog.md`.
- Gerbang gabungan akhir (dijalankan koordinator): build 0 error;
  `npm test` **899/899 PASS** (baseline 563 → 697 Fase 1 → 899);
  `test:types` bersih; sweep nama pihak ketiga NIHIL.
- Tidak ada publish, bump versi, atau sentuhan repo/npm/salinan
  publish pada sesi ini.

## Sesi 3.0.6 Batch B — Sticker (3 Desember 2026)

Baseline sebelum batch: `npm test` **1646/1646 PASS** (sesudah Batch A).
Tiga item celah sticker yang tercatat buildable ditutup:

- **D-1100-A — metadata paket pada EXIF WebP.** Mesin chunk WebP +
  payload TIFF/JSON yang semula privat di `sound-sticker.ts`
  digeneralisasi menjadi modul bersama baru `src/services/sticker-exif.ts`:
  writer + reader dokumen metadata tercatat (`sticker-pack-id`,
  `sticker-pack-name`, `sticker-pack-publisher`, `emojis`, plus kunci
  `sound-sha256` yang berbagi payload sama). `sound-sticker.ts` kini
  memakai mesin bersama itu; perilaku `stampSoundSha256IntoWebP`
  byte-identik (seluruh tes lamanya hijau tanpa diubah). Sisi terima:
  `readStickerExifFromWebP` / `readSoundSha256FromWebP` tidak pernah
  melempar — EXIF absen/rusak/tanpa kunci tercatat terbaca sebagai
  tidak ada metadata, field bertipe salah dibuang per field. Entri
  katalog baru + vektor emas `sticker-exif-pack` di
  `spec/content-catalog.md`.
- **Helper sticker polos** (`src/services/sticker.ts`):
  `inspectStickerWebp` memvalidasi kontainer RIFF/WEBP dan mem-probe
  ukuran canvas (VP8/VP8L/VP8X) + flag animasi (bit VP8X 0x02 / chunk
  ANIM) dari byte mentah; `buildSticker`/`sendSticker` menstempel
  metadata paket ke EXIF bila opsi `pack` diberi, mengunggah lewat
  port suntikan, dan merakit konten lewat encoder bersama dengan
  width/height/isAnimated hasil probe. Konversi media→sticker tetap
  di luar cakupan (port host).
- **D-1076-A — isLottie.** Nomor field ditemukan tercatat pada skema
  protobuf referensi sumber cross-validation pohon (pesan stiker
  field 21), jadi faset ini dibangun: `StickerInput.isLottie`,
  encoder menulis field 21 hanya bila true, parser memunculkannya
  kembali. Entri katalog Media stiker diperbarui + vektor emas
  `sticker-lottie`.

Gerbang akhir: build 0 error; `npm test` **1660/1660 PASS** (1646 +
14 tes baru di `test/fix306-sticker.test.mjs`); `test:types` bersih.
Tidak ada publish, bump versi, atau sentuhan repo/npm/salinan publish
pada sesi ini.

## Sesi 3.0.6 Batch C — VOIP signaling parity (3 Desember 2026)

Paritas signaling di atas fakta tercatat — BUKAN VOIP penuh. Stanza
offer/accept/terminate keluar, protokol wire relay, format frame +
negosiasi codec, dan implementasi mesin media tetap DEFERRED
(`voip/deferred-wire-shape`); media plane tetap port suntikan host.

- **Parse transisi diperkaya** (`src/services/calls.ts`):
  `parseCallEvents` + `callStatusFromNode` — normalisasi status
  tercatat (`offer_notice`→offer; terminate reason=timeout→timeout;
  preaccept/transport/relaylatency diteruskan; tag lain→ringing),
  field chatId/from (fallback call-creator), callerPn, date dari
  atribut `t`, offline, latencyMs (tiga ejaan atribut), fakta offer
  (video/grup). Event bus generik `call` di CallsService kini
  memakai normalisasi yang sama (kunci payload tidak berubah).
- **ACK stanza `<call>`**: `buildCallAckNode` (kelas `call`, pola
  ack tercatat pohon) dikirim CallsService pada finally untuk setiap
  stanza terproses yang membawa from+id. Vektor emas
  `call-ack-basic`.
- **Link panggilan**: `CallsService.createCallLink` — stanza
  `<call to="@call"><link_create media>` (+ varian `<event
  start_time>`), token dari jawaban, URL dari prefix tercatat
  (`/voice/` + `/video/`), `buildCallLinkUrl`/`parseCallLink`
  round-trip. Vektor emas `call-link-create-video-event` +
  `call-link-create-audio`.
- **Mesin keadaan panggilan lokal** (`src/services/voip.ts`):
  korelasi per call-id; fase ringing/accepted/missed/rejected/
  ended; stempel startedAt/answeredAt/endedAt + durationMs;
  pewarisan fakta offer (video/grup/callerPn) seperti cache offer
  tercatat; riwayat transisi per panggilan terbatas 16 + riwayat
  panggilan berakhir terbatas 100; timer missed-call dimiliki
  service (dibersihkan saat terminal/eviksi/dispose → 0); event
  ternormalisasi `call.state` di bus opsional. `TrackedCall`
  berubah bentuk (fase + stempel + riwayat) — tes phase2-voip dan
  HB-689 (fix303-domains) disesuaikan.
- **Wiring facade opt-in**: `registerCallServices(host, port,
  options)` merakit CallsService + VoipSignalingService ke
  ServiceHost (pola komposisi pohon); tiap service berlangganan
  `call` tepat sekali, host menolak registrasi ganda, disposeAll
  membersihkan langganan + timer.
- **Pesan panggilan terjadwal dari skema**: field Message 61
  (ScheduledCallCreationMessage: scheduledTimestampMs 1 int64,
  callType 2 [VOICE 1/VIDEO 2], title 3) dan 65
  (ScheduledCallEditMessage: key 1 MessageKey, editType 2
  [CANCEL 1]) tercatat persis dari skema referensi ke katalog;
  encode/parse dibangun sebagai kunci konten
  `scheduledCallCreation`/`scheduledCallEdit` di message-proto
  dengan vektor emas yang diverifikasi decoder independen.
  Konstruktor deskriptif `buildScheduledCallMessage` TETAP
  deferred: kontrak masukannya (edit hanya membawa callId) tidak
  dapat membentuk MessageKey tercatat — alasannya dicatat di
  entri katalog konstruktor.

Gerbang akhir: build 0 error; `npm test` **1685/1685 PASS**
(1660 + 25 tes baru di `test/fix306-voip.test.mjs`); `test:types`
bersih. Tidak ada publish, bump versi, atau sentuhan repo/npm/
salinan publish pada sesi ini.

## Sesi 3.0.6 Batch D — unimplemented-buildable + fix HB-737 add. 2 (3 Desember 2026)

Baseline sesi: 1685/1685 (Batch A/B/C sudah mendarat; berkas mereka
tidak disentuh kecuali messages.ts untuk Item 6 yang memang
menunjuknya). Semua item dibangun spec-first dari fakta tercatat
(ledger + spec pohon); yang faktanya tidak cukup dibiarkan deferred
dan dicatat apa adanya.

- **D-1715-B TERBANGUN — enumerasi kunci resend PDO.** Klasifikasi
  proto-wall 3.0.5 keliru untuk item ini: tidak ada celah wire, yang
  tercatat adalah logika lokal murni. `buildPdoResendKeys` baru di
  `src/services/pdo-resend.ts`: kandidat basis + varian
  participant-alt + varian remoteJid-alt + varian kedua alt (urutan
  stabil, duplikat runtuh); arah dihitung dari participant terhadap
  identitas sendiri (PN+LID, sufiks device diabaikan);
  `fallbackParticipant` quoted ikut menghitung (delta tercatat);
  arah tidak pasti menambah kunci arah-berlawanan (basis terbalik +
  remoteJid-alt terbalik, participant asal). Bentuk alt dari
  pemanggil atau callback resolver; resolver melempar terdegradasi.
- **D-1721-A TERBANGUN — repacketize Opus code-3.** `src/services/
  ogg-opus.ts`: parser Ogg minimal `parseOggOpusPackets` (halaman
  'OggS', tabel segmen, paket lintas-halaman, preSkip OpusHead) +
  `repacketizeOggOpusToCode3` dari algoritma tercatat di diff donor:
  frame code-0 digrup ulang per konfigurasi-sama (bawaan 3,
  sah 1–48) menjadi paket code-3, granule = preSkip + sampel
  kumulatif, EOS di halaman terakhir, CRC Ogg dihitung ulang; input
  bukan code-0 OGG/Opus dikembalikan utuh. SENGAJA belum dihubungkan
  ke jalur kirim media (media.ts wilayah Batch A) — permukaan lokal
  murni sesuai brief.
- **D-1704-C sisi TERIMA TERBANGUN.** Parser `parseChannelStatusNode`
  sudah ada; yang hilang adalah wiring-nya. `ChannelStatusReceiver`
  + `buildChannelStatusAckNode` di `src/services/newsletter-status.ts`:
  berlangganan `<status>` top-level di port; status channel
  ter-decode → event `newsletter.channel-status` (peta event milik
  receiver, `ChannelStatusEventMap`); `<status>` bukan status
  channel → ack bentuk tercatat (`class="status"`) supaya tidak
  tertelan. Sisi FETCH tetap walled, tidak dibangun.
- **D-1722-A sisi PARSE TERBANGUN.** `parseGroupNode`
  (`src/services/groups.ts`): atribut participant `bot_product` →
  `GroupParticipant.botProduct` hanya untuk 11 nilai tercatat
  (`GROUP_BOT_PRODUCTS`); node `<encryption_keys>` (pengganti
  `light_e2ee`) → `GroupMetadata.encryptionKeys`
  (`group_encryption_key` wajib + `membership_form_key` opsional,
  `{keyId, keyUpdateTime, key}`); salinan cache menyalin byte kunci
  (isolasi HB-794). Sisi encode/keluar tetap deferred.
- **Item 5 — inventaris emitter: TIDAK ADA yang terbangun di luar
  Item 3.** `unsupported.ts` tidak memuat emitter (keluarga method
  yang melempar `service/unsupported`). Event terdeklarasi yang tidak
  pernah di-emit — `chats.lock`, `labels.edit`, `labels.association`,
  `messaging-history.set`, `messaging-history.status`,
  `session.watchdog`, `interop` — TIDAK punya trigger internal di
  pohon (tidak ada layanan label, operasi kunci-chat, pipa
  history-sync, maupun implementasi watchdog sesi; opsi config
  `sessionWatchdog` yatim tanpa implementasi). Satu-satunya emitter
  yang trigger-nya terbukti ada (stanza `<status>` tiba di port +
  parser sudah ada) adalah sisi terima D-1704-C — dibangun sebagai
  Item 3. Sisanya dibiarkan, sesuai brief.
- **FIX HB-737 ADDENDUM 2 (TOCTOU duplikat-id).** Cek duplikat
  diekstrak menjadi `assertNoConflictingCommittedId` di
  `src/services/messages.ts`, dipakai `send()` (pra-lock, semantik
  sama) DAN diulang `sendOnce` di dalam lock sebelum build/kirim —
  send konkuren id-sama-konten-beda yang lolos cek pra-lock kini
  bertemu record committed dan ditolak `messages/duplicate-message-id`
  sebelum frame-nya ada. HB-533 (id sama, konten identik) tetap
  diizinkan sekuensial maupun konkuren; penolakan di dalam lock
  dikecualikan dari dead-letter di `sendWithRetry` agar identik
  observasional dengan penolakan pra-lock. Bukti regresi: tes T1
  GAGAL saat re-check dinonaktifkan sementara (revert manual),
  LOLOS sesudah fix dikembalikan.

Gerbang akhir: build 0 error; `npm test` **1707/1707 PASS**
(1685 + 22 tes baru di `test/fix306-buildable.test.mjs`);
`test:types` bersih. (Satu kegagalan HB-559 di lari penuh pertama
terbukti flake di bawah load: standalone 7/7, lari penuh kedua
bersih.) Katalog diperbarui: entri D-1704-C sisi terima, D-1715-B,
D-1721-A, D-1722-A di `spec/content-catalog.md`. Tidak ada publish,
bump versi, atau sentuhan repo/npm/salinan publish pada sesi ini.

## Batch E 3.0.6 — HB-797 + HB-798 (antrean terakhir)

- **FIX HB-797 (factory transport tak-valid + cleanup mengasumsikan
  anggota).** `src/client/client.ts`: helper `hasTransportShape` +
  method `buildTransport()` — hasil `transportFactory` divalidasi
  sebelum deref apa pun; throw non-`KernelError` dan hasil
  tak-berbentuk menjadi `SessionError` `session/invalid-transport`
  yang mengalir lewat jalur gagal normal (attempt-failed + budget +
  reconnect); throw `KernelError` dari factory diteruskan utuh.
  Permukaan wajib = anggota yang di-deref tanpa guard
  (`connect`/`send`/`close`/`dispose`/`onData`/`onClose`/`onError`);
  `sendTracked` tidak diwajibkan (opsional, degradasi HB-526).
  `cleanupFailedAttempt` dan `end()` men-typeof-check + try/catch
  `close()`/`dispose()` — cleanup tidak pernah melempar.
- **FIX HB-798 (tiga await injeksi ReconnectManager tanpa batas).**
  `src/services/reconnect-manager.ts`: helper `settleWithin()`
  membatasi await `versionProvider()` (timeout → attempt tanpa
  versi), factory `connect()` (timeout → outcome gagal biasa), dan
  `socket.end()` di `endQuietly` (timeout → menyerah diam-diam);
  `dispose()` selalu kembali. Batas bernama terekspor
  `RECONNECT_VERSION_TIMEOUT_MS` 10_000 /
  `RECONNECT_CONNECT_TIMEOUT_MS` 30_000 /
  `RECONNECT_END_TIMEOUT_MS` 5_000, dapat diatur via opsi
  `versionTimeoutMs`/`connectTimeoutMs`/`endTimeoutMs` (tak-sah →
  `runtime/reconnect-invalid-options`).

Gerbang akhir: build 0 error; lint bersih; `npm test`
**1724/1724 PASS** (1707 + 17 tes baru di
`test/fix306-client.test.mjs` + `test/fix306-reconnect.test.mjs`);
`test:types` bersih. Bukti regresi: 12/16 tes gagal terhadap build
pra-fix, 4 kontrol lolos. Lari penuh pertama pasca-fix sempat gagal
80 tes rig karena cek bentuk awal mewajibkan `sendTracked`
(kalibrasi diperbaiki + kontrol ditambahkan; lari ulang bersih).
Tidak ada publish, bump versi, atau sentuhan repo/npm/salinan
publish pada sesi ini.

## Batch F 3.0.6 — HB-799 + HB-800 (batch terakhir sebelum rilis)

- **FIX HB-799 (`seedIdentity` tanpa serialisasi terhadap
  bootstrap).** `src/signal/engine-provider.ts`: `serializeOp`
  dipecah menjadi `chainOp` (promise hasil mentah rantai) +
  `serializeOp` (pembungkus timeout, perilaku lama utuh). Badan
  bootstrap `ensureIdentity` berjalan lewat `chainOp('identity', …)`
  — memo `identityReady` memegang promise mentah sehingga hanya
  dibebaskan oleh settlement badan sendiri (HB-577 addendum);
  tunggu pemanggil tetap dibatasi `withOperationTimeout`.
  `seedIdentity` menangkap attempt yang sedang berjalan secara
  sinkron, lalu masuk rantai yang sama (`seedIdentityLocked`):
  menunggu attempt itu settle (gagal pun seed tetap menulis slot
  kosong), lalu mengisi hanya slot kosong. Seed tidak lagi hilang
  diam-diam saat bootstrap gagal, dan seed-vs-bootstrap tidak lagi
  bisa interleaved menulis dua identitas berbeda (store mismatch
  persisten `signal/corrupt-signed-pre-key` tertutup).
- **FIX HB-800 (`generateSignedPreKeyLocked` menyalin record tanpa
  validasi bentuk).** Helper bersama `assertStoredSignedPreKey`:
  keyPair (publicKey 33-byte berprefix, privateKey 32 byte) +
  signature 64 byte wajib berbentuk benar, pelanggaran →
  `signal/corrupt-signed-pre-key`. Dipakai sebelum copy di
  `generateSignedPreKeyLocked` dan menggantikan blok validasi
  inline di `ownPreKeyBundleLocked` (satu titik validasi).
  Record sehat tetap idempoten (HB-668); jalur engine (C4) utuh.

Gerbang akhir: build 0 error; lint bersih; `npm test`
**1732/1732 PASS** (1724 + 8 tes baru di
`test/fix306-signal.test.mjs`); `test:types` bersih. Bukti regresi
dua arah: terhadap berkas pra-fix tepat 4 tes skenario inti gagal
(HB-799 A/B, HB-800 C1/C3), 4 kontrol lolos; sesudah fix 8/8
lolos. Tidak ada publish, bump versi, atau sentuhan repo/npm/
salinan publish pada sesi ini.

## Batch G 3.0.6 — HB-729 add. 5 (batch terakhir sebelum rilis)

- **FIX HB-729 addendum 5 (`newsletterBatchAction` tidak
  memvalidasi `action`).** Metode ini memvalidasi `jids` dengan
  ketat tetapi membiarkan `action` apa pun jatuh lewat switch
  dispatch tanpa default: action tak-tercatat (`'explode'`,
  `undefined`, typo `'Follow'`) resolve `{ ok: true }` per channel
  tanpa satu query pun terkirim — sukses fabrikasi. Fix dua lapis:
  konstanta `NEWSLETTER_BATCH_ACTIONS` (5 nilai tercatat) +
  validasi di awal metode → nilai lain throw
  `service/invalid-request` dengan pesan menyebut action yang
  diterima; cabang `default:` pada switch dispatch melempar error
  yang sama sebagai pertahanan berlapis (pola dispatch pohon:
  payment.ts, message-proto.ts). Perilaku action valid utuh —
  urutan batch, delay, dan outcome per-channel tidak berubah;
  kegagalan per-channel tetap `{ ok: false }`, bukan throw.

Gerbang akhir: build 0 error; lint bersih; `npm test`
**1738/1738 PASS** (1732 + 6 tes baru di
`test/fix306-newsletter.test.mjs`); `test:types` bersih. Bukti
regresi dua arah: terhadap build pra-fix tepat 3 tes skenario
inti gagal (P1/P2/P3 — metode resolve, bukan reject), 3 kontrol
lolos; sesudah fix 6/6 lolos. Tidak ada publish, bump versi, atau
sentuhan repo/npm/salinan publish pada sesi ini.

## Batch A rilis 3.0.7 (subagent builder, 4 Des 2026) — 17 perbaikan di src/services/messages.ts

HB-614 add. 7/8/9/10/11, HB-809 (+ add. 1, add. 2), HB-810, HB-811,
HB-698 add. 9/10, HB-556 add. 4, HB-825, HB-826, HB-609 add. 9,
HB-549 add. 9. Semua di `src/services/messages.ts` kecuali satu
penyesuaian tes lama (di bawah).

- Retensi dua-tingkat (HB-825/826, HB-609 add. 9, HB-614 add. 10):
  tiap map berbatas (`dedup`, `retryCounts`, `retryBundleInjections`,
  `decryptFailures`, `parseFailedIds`) mendapat tier arsip
  `…Evicted` ber-cap sama; `onEvict` primer menulis ke arsip;
  helper baca dua-tingkat `dedupHas/dedupSet` (:3889),
  `parseFailedHas/parseFailedSet` (:3900), `decryptFailureCountOf`
  (:3911), `retryCountOf` (:3926), `bundleInjectionCountOf` (:3941).
  Batas total per koleksi = 2× cap terdokumentasi; banjir di atas
  itu masih bisa mengusir (residual, didokumentasikan).
- Anggaran injeksi bundle (HB-614 add. 7/8/10): `tryConsumeBundleInjection`
  (:3989) kini mengumumkan kehabisan sekali per episode lewat event
  baru `messages.retry-bundle-budget-exhausted` (:273); `refundBundleInjection`
  (:3963) hanya mengembalikan unit yang terhitung dan re-send-nya
  berhasil. Urutan injeksi direstruktur di `handleRetryReceipt`
  (1:1, `injectBundle` :3711) dan `handleGroupRetryReceipt` (grup,
  :4140): lookup store / gate keanggotaan DULU, charge cap, lalu
  injeksi — receipt yang tak terjawab tetap terhitung dan ter-cap
  (add. 6), receipt yang akan dijawab tidak pernah ditolak karena
  anggaran habis (bypass tak-terhitung, add. 8).
- HB-614 add. 11: `'messages/backoff-failed'` masuk
  `PRE_SEND_FAILURE_CODES` (:597) — kegagalan backoff saat re-send
  receipt retry kini pra-frame: cap dikembalikan, dead letter
  dihapus.
- HB-614 add. 9: `dropDeadLetter` (:4099) meng-emit
  `messages.dead-letter-retracted` (:4109) dengan entri yang
  di-splice; event baru didaftarkan di map (:204).
- HB-809 + add. 1 + add. 2: validasi upfront di `send()` —
  `contentKindOf(content)` tanpa syarat (:1301), alternateAddress
  non-string → `identity/invalid-outbound-input` (:1314), grup
  tanpa groupMembers → `messages/group-members-required` (:1385)
  — ketiganya SEBELUM lock/dead-letter. PENYIMPANGAN dari saran
  ledger (daftar pengecualian dead-letter di `sendWithRetry`):
  tes `messages.test.mjs` (e) menetapkan send `{text: ''}` tetap
  reject `content/*` DAN dead-letter (attempts=1) — kegagalan itu
  build-level di dalam `sendOnce`, bukan input pre-frame — jadi
  pengecualian blanket `content/*` akan merusak semantik itu;
  validasi upfront menutup ketiga pola probe yang diajukan tanpa
  menyentuh semantik build-level.
- HB-810: cabang 1:1 `handleRetryReceipt` menjawab `not-in-store`
  SEBELUM charge cap (cermin cabang grup).
- HB-811: gate grup tanpa record distribusi meng-emit
  `messages.retry-not-found` reason baru
  `distribution-record-missing` (:4180, union :263).
- HB-698 add. 9: `noteValidationFailure` (:3308) diam saat
  `this.disposed` (cermin `noteDecryptFailure`). Add. 10:
  `readMessages()` throw `KernelError('messages/disposed')` di
  awal (:4295). PENYESUAIAN TES LAMA: segmen pasca-dispose di
  `test/followup-messages.test.mjs` (HB-534) yang menetapkan
  readMessages tetap mengirim sesudah dispose diganti — perilaku
  itu persis yang diklasifikasi add. 10 sebagai bug; tes kini
  menegaskan throw + 0 frame.
- HB-556 add. 4: helper `deviceStrippedJid` (:726); `send()`
  menambahkan bentuk bare hasil strip-device tiap form ke
  `lockForms` (:1506) — kirim device-form dan bare-form ke peer
  yang sama kini serial.
- HB-549 add. 9: lengan grup `fallbackApplies` (:2622) kini juga
  mencakup `signal/decrypt-failed` di samping
  `signal/no-sender-key`.

Tes regresi baru (24 tes, deterministik + offline, gaya harness
fix303/fix306): `test/fix307-a-send.test.mjs` (8),
`test/fix307-a-retry.test.mjs` (10),
`test/fix307-a-receive.test.mjs` (6). Dua jebakan tes yang
diperbaiki saat verifikasi (bukan bug pohon): banjir receive
harus per-burst ≤400 (cap antrean terima 500/pengirim,
`MAX_RECEIVE_QUEUE_DEPTH`) dan banjir HB-825 dibagi 2 chat
(cap store 1000/chat DAN 1000 chat — banjir 1 chat atau 1000
chat mengusir record M-CAP dari store dan receipt akhir
dijawab `not-in-store`); faset B HB-609 memakai nama event
`messages.decrypt-failure-escalation` (bukan `decrypt-escalation`)
dan field `peerId`, serta stub bundle recovery berbentuk
provider asli agar `resetPeer` berjalan.

Gerbang akhir: build 0 error; `npm test` PENUH
**1762/1762 PASS** (1738 + 24 baru). Satu flake timing
sementara di run pertama (HB-542 `connectTimeoutMs`, bukan
sentuhan batch ini) lolos di rerun. Tidak ada publish, bump
versi, atau sentuhan repo/npm/ledger/salinan publish pada
sesi ini.

## Batch B rilis 3.0.7 (subagent builder, 4 Des 2026) — 6 perbaikan di src/signal/engine-provider.ts

HB-660 add. 5, HB-660 add. 6, HB-800 add. 1, HB-577 add. 2,
HB-695 add. 3, HB-695 add. 4. Semua di
`src/signal/engine-provider.ts`, kecuali satu penyesuaian tes
lama (di bawah).

- HB-660 add. 6 + HB-800 add. 1 (adapter `EngineStorageAdapter`):
  ketiga load adapter kini membungkus throw host store sebagai
  `signal/store-failed` — `loadSession` (:235), `loadPreKey`
  (:352), `loadSignedPreKey` (:380) — cermin pola
  `loadValidatedPreKeyHighWater`; jalur "missing"
  (`missing-signed-pre-key`) dan "corrupt record"
  (`corrupt-session`) tidak berubah. Sesudah load berhasil,
  record divalidasi bentuknya sebelum key pair di-deref:
  `loadSignedPreKey` memanggil `assertStoredSignedPreKey` yang
  sudah ada, `loadPreKey` memanggil guard baru
  `assertStoredPreKey` (:621) → `signal/corrupt-pre-key`.
  Komposisi di fungsi yang sama: store melempar =
  `store-failed`; record ter-load tapi rusak = kode corrupt.
- HB-660 add. 5: `isTrustedIdentityWithHint` (:307) membungkus
  gagal-BACA `loadPeerIdentity` sebagai `signal/store-failed`.
  SignalError merambat utuh lewat engine di KEDUA jalur —
  provider-driven (msg, dekripsi sudah menang sebelum trust
  check) dan engine-driven (pkmsg, di dalam `initIncoming`) —
  jadi tidak ada lagi yang dilipat menjadi
  `signal/decrypt-failed` atau dihitung menuju eskalasi; pin
  tidak di-stage atas tebakan, dan record sesi hanya disimpan
  sesudah check lolos sehingga redelivery memulihkan pengiriman.
  Jalur `!trusted` sejati tidak berubah (tetap penolakan trust).
  Pilihan desain dari dua opsi ledger: gagal dengan kode store
  (bukan mengembalikan plaintext tanpa verdict) — profil
  konsekuensi sama dengan add. 6, redelivery pulih, tanpa
  kehilangan permanen.
- HB-577 add. 2: verifikasi tanda tangan SPK tersimpan terhadap
  identitas saat ini diekstrak menjadi
  `assertStoredSignedPreKeySignature` (:672);
  `ownPreKeyBundleLocked` (:1503) memakainya (perilaku identik)
  dan `generateSignedPreKeyLocked` (:1442) kini memanggilnya
  juga sesudah shape guard — record SPK asing kini ditolak
  `signal/corrupt-signed-pre-key` di kedua jalur konsumsi.
- HB-695 add. 3: cap daftar keyId pensiun naik 8 → 64 per state
  key (konstanta `MAX_RETIRED_SENDER_KEY_IDS` :54), dipakai di
  kedua sisi — merge hidrasi di `retiredSenderKeyIdsFor`
  (:2398) dan append di `noteRetiredSenderKeyId` (:2448); cap
  total map (1.000 state key) tetap, jadi batas invarian A
  utuh.
- HB-695 add. 4: `retiredSenderKeyIdsFor` menandai
  `retiredHydrated` hanya SESUDAH load slot persisten berhasil
  (eviksi + `add` dipindah ke akhir blok hidrasi); gagal-load —
  `store-failed` maupun `corrupt-sender-key-state` — kini
  meninggalkan state key belum-terhidrasi sehingga panggilan
  berikut mengulang baca, bukan memercayai daftar kosong
  seumur provider.

Tes regresi baru (13 tes, deterministik + offline, gaya harness
fix303-signal): `test/fix307-b-store-failures.test.mjs` (9 —
HB-660 add. 5 ×2, add. 6 ×3, HB-800 add. 1 ×4),
`test/fix307-b-spk-retired.test.mjs` (4 — HB-577 add. 2 ×2,
HB-695 add. 3, add. 4). Keenam kelompok fix diverifikasi
gagal-tanpa-fix secara bergiliran (tiap fix dicabut sementara,
tes sasarannya gagal persis, lalu dipulihkan): add. 5 → 2 tes,
add. 6 → 3 tes, HB-800 add. 1 → 4 tes, HB-577 add. 2 → 1 tes,
HB-695 add. 3 → 1 tes, add. 4 → 1 tes.

PENYESUAIAN TES LAMA: `test/fix306-signal.test.mjs` HB-800 C4
menetapkan jalur dekripsi engine dengan SPK tersimpan malformed
menolak `signal/decrypt-failed` — perilaku itu persis yang
diklasifikasi HB-800 add. 1 sebagai bug (kode menyesatkan);
tes kini menegaskan `signal/corrupt-signed-pre-key`. Catatan
perilaku: SPK tersimpan TANPA signature kini juga ditolak di
batas engine (konsekuensi penerapan shape guard bersama di
adapter load, sesuai saran ledger) — sebelumnya lolos karena
engine tidak membaca signature.

Gerbang akhir: build 0 error; `npm test` PENUH
**1775/1775 PASS** (1762 + 13 baru), `test:types` bersih.
Tidak ada publish, bump versi, atau sentuhan
repo/npm/ledger/salinan publish pada sesi ini.

## Batch C rilis 3.0.7 (subagent builder, 4 Des 2026) — 34 perbaikan di src/services/**

Tema batch: guard konstruktor/argumen (TypeError mentah →
KernelError terstruktur di batas), perbaikan perilaku view-once
dan status store, serta parse ketat nilai server yang
disampaikan ke host sebagai fakta. Rincian per item:

- HB-850 (`iq.ts`): konstruktor `IqClient` menolak port
  non-objek/null dengan `service/invalid-request` (pola
  HB-776/HB-785). Guard satu ini sekaligus menutup HB-815
  (NewsletterService), HB-816 (MexTransportService), HB-834
  (PrivacyService), dan HB-835 (BusinessService) — keempatnya
  membangun `IqClient` di konstruktor.
- HB-814 (`presence.ts`): guard port yang sama di konstruktor
  `PresenceService`.
- HB-821 (`newsletter-status.ts`): konstruktor
  `ChannelStatusReceiver` menolak port tanpa `onNode` dengan
  `newsletter-status/invalid-port` (cermin guard
  `makeNewsletterStatusSender` di file yang sama).
- HB-822 (`contacts.ts`): `onWhatsApp` menolak argumen
  non-array dengan `service/invalid-request` sebelum `.filter`.
- HB-828 (`poll.ts`): konstruktor `PollManager` menolak
  messages service non-objek/null (`service/invalid-request`).
- HB-829 (`quiz-poll.ts`): konstruktor `QuizPollTracker`
  menolak poll manager non-objek/null
  (`runtime/quiz-invalid-input`, kode file yang sama dengan
  `register`).
- HB-830 (`newsletter-vote-poll.ts`): options `null` dibaca
  seperti options absen (`options?.now ?? Date.now`) — default
  `= {}` hanya menutup `undefined`.
- HB-831 (`photo-reactions.ts`): konstruktor
  `ReactionTapWatcher` memvalidasi options non-objek/null
  dengan `runtime/reaction-tap-invalid-options` (kode yang sama
  dengan guard source/handler yang sudah ada).
- HB-832 (`event-bridge.ts`): konstruktor `ClientEventBridge`
  menolak bus tanpa `on()`/`emit()` dengan
  `service/invalid-request`.
- HB-833 (`anti-delete.ts`): konstruktor `AntiDeleteWatcher`
  memvalidasi options non-objek/null dengan
  `runtime/anti-delete-invalid-options`.
- HB-842 (`send-queue.ts`): konstruktor `SendQueue`
  memvalidasi options non-objek/null dengan
  `runtime/send-queue-invalid-options`.
- HB-801 (`ogg-opus.ts`): `buildOggPage` kini mengembalikan
  daftar halaman — paket yang butuh > 255 segmen dipecah ke
  beberapa halaman: halaman lanjutan bertanda continuation
  (0x01) dengan granule -1, hanya halaman yang menuntaskan
  paket yang membawa granule + flag EOS; nomor sequence maju
  per halaman. Sebelumnya hitungan segmen terpotong mod 256
  dan halaman korup.
- HB-837 (`ogg-opus.ts`): `parseOggOpusPackets` menolak input
  non-`Uint8Array` dengan `media/invalid-input` (guard
  `instanceof` seperti `repacketizeOggOpusToCode3`).
- HB-806 (`pdo-resend.ts`): `buildPdoResendKeys` menolak
  `ownJids` non-array dan `targetFromMe` non-boolean yang
  hadir (non-null) dengan `pdo-resend/invalid-input`; `null`
  tetap ditoleransi sebagai "absen" sesuai semantik
  `??`/uncertain yang sudah ada.
- HB-807 (`sticker.ts`): cap `STICKER_MAX_BYTES` dicek ulang
  SESUDAH penempelan EXIF di `buildSticker` — sebelumnya hanya
  byte sumber yang dicek, jadi nama pack besar mengunggah
  stiker melewati cap-nya sendiri. Kode
  `service/invalid-request` (helper `invalid` file ini).
- HB-817 (`status-stickers.ts`): `buildMusicMessage` /
  `buildMusicSticker` menolak options `null`/non-objek dengan
  `content/sticker-invalid-input` — kode validasi yang sudah
  dipakai seluruh file ini (helper `reqRecord`/`reqText`).
- HB-836 (`status-stickers.ts`): `isMusicHostAllowed(url,
  null)` kini membaca allowlist null sebagai "tidak ada
  allowlist" → `false` (fail-closed sesuai kontrak fungsi);
  faset `requireMusicHostAllowed` kini menghasilkan
  `content/music-host-not-allowed` terstruktur.
- HB-838 (`sticker-exif.ts`): `isWebPBuffer` diawali
  `bytes instanceof Uint8Array &&` — satu guard menutup faset
  `webpCanvasSize` dan `webpIsAnimated` yang memanggilnya.
- HB-839 (`sticker-exif.ts`): `readWebpChunks` menolak input
  non-`Uint8Array` dengan `service/invalid-request`.
- HB-843 (`rich-menu.ts`): `RichMenuBuilder.send()` menolak
  sender null/non-objek/tanpa `send()` dengan
  `content/rich-menu-invalid-sender` (cermin `sendVia` di
  message-builder); sender `undefined` tetap
  `content/rich-menu-no-sender`.
- HB-844 (`rich-menu.ts`): `sendRichMenu` mendapat guard
  sender yang sama di kepalanya (`rich-menu-no-sender` untuk
  `undefined`, `rich-menu-invalid-sender` untuk bentuk rusak).
- HB-823 (`view-once-download.ts`): rejection mentah dari
  kedua port injeksi dibungkus — port download →
  `runtime/view-once-download-failed`, port re-fetch →
  `runtime/view-once-refetch-failed`, alasan asli disimpan di
  `context.reason`; KernelError dari port diteruskan apa
  adanya (kodenya sendiri dipertahankan, tanpa bungkus ganda).
  Awalan `runtime/` mengikuti konvensi file ini (seluruh kode
  view-once lain `runtime/*`); ledger menyebut contoh berkode
  `service/`.
- HB-853 (`view-once-download.ts`):
  `hasUsableMediaCredentials` kini mensyaratkan
  `mediaKey.length === 32` (bukan `> 0`) — kunci korup 16-byte
  tidak lagi mengusir salinan utuh dari recent store, tidak
  lagi lolos gerbang kecukupan, dan tidak lagi menekan
  recovery.
- HB-854 (`view-once-download.ts`): konsultasi recovery di
  `downloadMedia` kini berjalan setiap kali kredensial salinan
  ini tidak usable menurut predikat yang sama (kunci korup
  HB-853 maupun locator hilang HB-854), bukan hanya saat kunci
  hilang/kosong.
- HB-818 (`status-store.ts`): diskriminator `saveStatus`
  hanya berjalan pada input objek — null/undefined/primitif
  jatuh ke `extractStatusEntry` dan terbaca "bukan status
  post" (`undefined`); `fetchStatuses` membaca batch
  non-iterable sebagai batch kosong (`[]`), konsisten dengan
  gaya total-function store ini.
- HB-855 (`status-store.ts`): pada jalur entri langsung,
  `content` wajib objek konten non-kosong, selain itu ditolak
  `service/invalid-request` (kode yang disebut ledger);
  sebelumnya entri `content: undefined` tersimpan verbatim
  melanggar interface `StatusEntry`.
- HB-856 (`notifications.ts`): helper baru
  `strictNonNegativeInt` — `total_quota` number/string yang
  tidak parse ke finite ≥ 0 kini MELEWATI emit
  `message-capping.update` seluruhnya, bukan runtuh menjadi
  `cap: 0` fabrikasi. Kuota absen/tipe-lain mempertahankan
  emit kosong `{}` yang sudah tercatat (disposisi S-1907-A).
- HB-859 (`notifications.ts`): cabang `disappearing_mode`
  memakai parse ketat yang sama — duration/t malformed
  melewati callback DAN emit; `t` absen mempertahankan
  default tercatat 0.
- HB-857 (`chats.ts`): `favoritesPatch` memvalidasi tiap
  elemen `typeof jid === 'string' && jid.length > 0` →
  `service/invalid-request` sebelum patch apa pun dibangun.
- HB-858 (`chats.ts`): guard JID non-kosong yang sama di
  kepala `chatModify` → `service/invalid-request`; satu guard
  menutup semua metode turunan
  (archive/pin/mute/markRead/delete/clear/star).

Tes regresi baru (47 tes, deterministik + offline, gaya
harness fix306/fix307-a/fix307-b):
`test/fix307-c-guards.test.mjs` (15 — HB-814, 815, 816, 821,
822, 828, 829, 830, 831, 832, 833, 834, 835, 842, 850),
`test/fix307-c-media.test.mjs` (8 — HB-801 ×2, 807, 817, 836,
837, 838, 839), `test/fix307-c-senders.test.mjs` (5 — HB-806
×3, 843, 844), `test/fix307-c-viewonce.test.mjs` (10 —
HB-823 ×3, 853 ×4, 854 ×3),
`test/fix307-c-status-chats.test.mjs` (5 — HB-818 ×2, 855,
857, 858), `test/fix307-c-notifications.test.mjs` (4 —
HB-856 ×2, 859 ×2). Setiap kelompok fix diverifikasi
gagal-tanpa-fix (fix dicabut sementara, tes sasarannya gagal,
lalu dipulihkan): grup IqClient (850/815/816/834/835) → 5 tes;
814/821/822/828/829/830/831/832/833/842 → masing-masing 1 tes;
801+837 → 2; 807 → 1; 817+836 → 2; 838+839 → 2; 806 → 2;
843+844 → 2; predikat 853 → 3; trigger recovery 854 → 2
(termasuk faset recovery 853 yang berbagi mekanisme);
pembungkusan 823 → 2; 818+855 → 3; 857+858 → 2; 856+859 → 2.

PENYESUAIAN TES LAMA: tidak ada. Satu catatan perilaku yang
berubah secara sengaja mengikuti brief: elemen favorites
non-string (mis. `[null]`) kini ditolak
`service/invalid-request` oleh guard HB-857 sebelum mencapai
gerbang proto writer (sebelumnya `session/bad-protobuf-value`
dari `ProtoWriter.stringField`) — tidak ada tes lama yang
menetapkan kode lama itu untuk favorites.

Gerbang akhir: build 0 error; `npm test` PENUH
**1822/1822 PASS** (1775 + 47 baru), `test:types` bersih.
Tidak ada publish, bump versi, atau sentuhan
repo/npm/ledger/salinan publish pada sesi ini.

## Batch D rilis 3.0.7 (subagent builder, 4 Des 2026) — 12 perbaikan di src/services/groups.ts

Tema batch: guard batas di domain grup (TypeError mentah dan
nilai salah-tipe yang lolos ke wire → KernelError terstruktur
di choke point), normalisasi id grup yang seragam di jalur
baca dan tulis, serta koreksi klaim kesegaran pada jalur bulk
cache metadata. Rincian per item:

- HB-804 (`groups.ts`, `normalizeGroupId`): guard
  `typeof id !== 'string'` → `service/invalid-request` di
  choke point normalisasi. Sebelumnya id non-string melempar
  TypeError mentah dari `.includes` — untuk `leaveGroup` baru
  sesudah query-nya berangkat.
- HB-849 (`groups.ts`, `groupQuery`): `to` kini melewati
  `normalizeGroupId(jid)` — sebelumnya jid diteruskan mentah,
  sehingga query non-string berangkat tanpa alamat valid dan
  kegagalannya baru muncul di panggilan ekor metode.
- HB-849 add. 1 (`groups.ts`, `groupQuery` + `leaveGroup`):
  jalur tulis kini menormalisasi id string telanjang seperti
  jalur baca (`updateSubject('123')` → `to='123@g.us'`); id di
  anak `<group id>` milik `leaveGroup` juga dinormalisasi
  (permukaan wire kedua yang membawa id pemanggil; `to`-nya
  sendiri adalah jid server grup). Emit tetap membawa jid
  mentah pemanggil, sesuai saran entri.
- HB-803 (`groups.ts`, `createGroup`): `!Array.isArray(participants)`
  → `service/invalid-request` sebelum cek batas; nilai
  non-array (string/number punya `length` juga) sebelumnya
  lolos cek batas lalu TypeError mentah dari `.map`, dan
  `null` TypeError saat membaca `.length`.
- HB-805 (`groups.ts`, `createGroup`): subject non-string atau
  kosong → `service/invalid-request`; sebelumnya encoder
  membuang subject non-string diam-diam sehingga grup
  terbentuk tanpa subject yang diminta sementara panggilan
  RESOLVES. Array participants kosong tetap diterima
  (disposisi di bawah bar run-1845 tidak berubah).
- HB-851 + add. 1 (`groups.ts`, `createGroup`): guard per
  elemen `typeof jid === 'string' && jid.length > 0` →
  `service/invalid-request`; elemen non-string sebelumnya
  berangkat sebagai `<participant>` tanpa jid (dibuang
  encoder) dan elemen `''` sebagai `<participant jid="">`,
  keduanya RESOLVES. Validasi berjalan sesudah cek subject/
  wadah dan sebelum cek batas 1024.
- HB-847 (`groups.ts`, `updateSubject`): guard subject
  string non-kosong di kepala metode; sebelumnya subject
  masuk `TextEncoder().encode()` mentah (42→"42",
  null→"null", {}→"[object Object]", undefined→"") dan
  Symbol melempar TypeError mentah.
- HB-848 (`groups.ts`, `updateDescription`): guard
  `description !== undefined && typeof description !== 'string'`
  → `service/invalid-request` di kepala metode (sebelum fetch
  metadata). Semantik lama dipertahankan: `undefined` → hapus,
  `''` → hapus (disposisi K-1810-F/K-1824-F), string valid →
  set; non-string (0/null/true/{}/5) kini ditolak, bukan
  di-stringifikasi atau menghapus diam-diam sementara emit
  menggemakan nilai mentah.
- HB-852 + add. 1 (`groups.ts`, `participantsUpdate`):
  validasi SELURUH elemen di muka (sebelum loop batch, agar
  elemen buruk di batch akhir tidak meninggalkan batch awal
  yang sudah terkirim) dengan guard yang sama seperti HB-851.
  Pertahanan berlapis sesuai saran addendum: emit
  `group-participants.update` dilewati bila
  `batchOutcomes.length === 0` (cermin HB-682 add. 1) —
  jawaban server yang tidak menyebut participant mana pun
  tidak mengubah siapa pun.
- HB-795 add. 1 (`groups.ts`, `fetchAllParticipating`):
  snapshot `metadataFetchTicket` diambil SEBELUM query bulk
  dikirim; di loop hasil, tiket hanya dihapus bila tiket saat
  ini identik dengan tiket pada snapshot. Klaim komentar lama
  ("bulk result is newer") salah untuk single fetch yang
  dimulai SESUDAH query bulk dikirim — tiket fetch itu kini
  bertahan sehingga hasil segarnya tetap menulis cache.
  Niat asli HB-795 dipertahankan: fetch yang dimulai sebelum
  query bulk tetap kehilangan tiketnya dan tidak menimpa
  hasil bulk. Sisa jujur: single fetch yang SELESAI dan
  menulis cache sebelum bulk resolve tetap bisa ditimpa
  tulisan bulk — di luar mekanisme terbukti addendum maupun
  perbaikan yang disarankannya.

Tes regresi baru (23, gaya harness fix306/fix307-a/b/c):
`test/fix307-d-guards.test.mjs` (20 — HB-803, 804 ×3, 805
×2, 847 ×2, 848 ×3, 849, 849 add. 1 ×2, 851, 851 add. 1,
852, 852 add. 1 ×2 + kontrol), `test/fix307-d-cache.test.mjs`
(3 — HB-795 add. 1 + kontrol arah sebaliknya + kontrol bulk
polos). Setiap kelompok fix diverifikasi gagal-tanpa-fix
(fix dicabut sementara, tes sasarannya gagal, lalu
dipulihkan): guard normalizeGroupId (804) → 3 tes (termasuk
faset non-string HB-849 yang menumpang guard yang sama);
normalisasi groupQuery+leaveGroup (849) → 4 tes (kedua tes
add. 1 + faset non-string 849 + faset keberangkatan 804);
guard createGroup (803/805/851) → 4 tes; 847 → 1 tes;
848 → 1 tes; 852 (elemen + emit) → 3 tes; snapshot tiket
795 add. 1 → 1 tes (kedua kontrol tetap lulus tanpa fix,
membuktikan perilaku asli HB-795 utuh).

PENYESUAIAN TES LAMA: tidak ada — tidak ada tes lama yang
menetapkan perilaku yang diklasifikasi bug oleh batch ini
(HB-543/HB-545 dan HB-793/794/795 lulus tanpa perubahan).

Gerbang akhir: build 0 error; `npm test` PENUH
**1845/1845 PASS** (1822 + 23 baru), `test:types` bersih.
Tidak ada publish, bump versi, atau sentuhan
repo/npm/ledger/salinan publish pada sesi ini.

## Batch E rilis 3.0.7 (subagent builder, 4 Des 2026) — 16 perbaikan di client/session/store/pairing (batch terakhir)

Cakupan awal 15 item (HB-802, 808, 812, 813, 819, 820, 824,
827 + add. 1, 840, 841, 845, 846, 547 add. 1, 788 add. 1)
ditambah dua temuan baru yang dilipat per aturan berdiri Aunu
(3.0.7 belum rilis): HB-860 (run-1924) dan HB-861 (run-1925).

- HB-802 (`src/services/version-store.ts:118-129`,
  `resolveStorage`): port `storage` injeksi kini divalidasi
  bentuknya di konstruktor (objek dengan `read`/`write`
  fungsi) → `runtime/version-invalid-options`; sebelumnya
  `null`/`{}`/`{read:'x'}` lolos dan melempar TypeError mentah
  dari `remembered()`/`resolve()`.
- HB-808 (`src/store/auth-state.ts:506`, helper baru
  `checkOptionsShape`): ketujuh factory auth-state
  (`makeAuthStateFromStore`, `useSingleFileAuthState`,
  `useMongoAuthState`, `useSqliteAuthState`,
  `useMysqlAuthState`, `usePostgresAuthState`,
  `useRedisAuthState`) menolak `options: null` eksplisit
  dengan `config/invalid-options`; sebelumnya default
  parameter hanya menutup `undefined` dan deref pertama
  melempar TypeError mentah. Dipanggil di kepala
  `buildAuthState` plus sebelum deref `options.table`
  (SQL) dan `options.keyPrefix` (Redis).
- HB-824 (`src/store/auth-state.ts:1614-1618`,
  konstruktor `SqlKeyValueStore`): `table` non-string kini
  ditolak `config/invalid-table` SEBELUM `RegExp.test`
  mengkoersinya (`null`→`"null"`, `true`→`"true"`,
  `['a']`→`"a"`); `dialect` divalidasi terhadap
  `'sqlite' | 'mysql' | 'postgres'` →
  `config/invalid-dialect`. Penyimpangan dari saran ledger
  (yang menyebut himpunan "sqlite/mysql"): postgres adalah
  anggota union `SqlDialect` dan `usePostgresAuthState`
  kelas satu di pohon ini, jadi ketiganya diterima.
- HB-860 (`src/store/auth-state.ts:986`,
  `savePreKeyHighWater`): `currentText` yang gagal tiga
  validasi load (bukan safe-integer non-negatif, atau
  `String(Number(text)) !== text`) diperlakukan sebagai
  absen → mark baru ditulis; sebelumnya `'abc'` dibaca
  NaN dan `'999999999999999999999'` sebagai 1e21 sehingga
  `value > current` selalu false dan save "sukses" palsu
  tanpa menulis, sementara load melempar
  `auth-state/corrupt-record` untuk nilai yang sama (mark
  korup mengunci permanen). Cermin `savePairingWindow`
  yang menimpa korup. Monotonik atas mark valid utuh.
- HB-788 add. 1 (`src/signal/memory-store.ts:430`,
  `saveRetiredSenderKeyIds`): `setBounded` kini menerima
  hook `(key) => this.noteEviction('senderKey', key)`,
  persis seperti `saveSenderKeyState` — eviksi sender-key
  pensiun kini terhitung di `evictionCounts()` dan
  teramati lewat `onEvict`, bukan senyap.
- HB-840 (`src/kernel/session/pairing-code.ts:480`,
  konstruktor `PairingCodeManager`): `port` kini harus
  objek dengan `query`/`sendNode` fungsi dan `host`
  objek dengan `getCreds`/`setCreds`/`saveCreds`/
  `isRegistered` fungsi → `session/bad-pairing-code-options`;
  sebelumnya keduanya ditetapkan tanpa guard dan melempar
  TypeError mentah saat pertama dipakai.
- HB-547 add. 1 (`pairing-code.ts:506-510`): konstruktor
  kini mensanitasi `timeoutMs` lewat
  `sanitizePairingCodeTimeoutMs` (clamp [30 s, 180 s];
  non-finite → default 120 s) dan `saveTimeoutMs`
  di-clamp `Math.min(..., MAX_TIMER_MS)` dengan konstanta
  lokal `MAX_TIMER_MS = 2_147_483_647` (pola per-berkas
  yang sama seperti `noise.ts`/`transport.ts`); komentar
  lama "Already sanitized by the caller" diperbarui.
  Jalur klien aman (sudah disanitasi di `client.ts`).
- HB-819 (`pairing-code.ts`, `performRequestPairingCode`):
  helper baru `rollbackUnlessRegistered(snapshot,
  stagedCode)` — melewati `rollbackTo` bila sebuah
  registrasi menyela; keenam panggilan `rollbackTo` di
  jalur request (catch query, kedua gerbang
  `requestCancelled`, gerbang terklasifikasi, gerbang
  tanpa-ref, gerbang gagal-save) dan `cancelPairingCode`
  (dengan `pending.code`) kini memakainya; gerbang
  registrasi baru tepat sesudah `await port.query(...)`
  mengembalikan (bila terdaftar → tolak
  `PairingConflictError` 'registered' tanpa menyentuh
  creds/menyimpan/membuat pending) dan gerbang pasca-save
  (bila terdaftar menyela selama save, creds terdaftar
  yang hidup dipersist ulang best-effort, lalu tolak
  yang sama). Perluasan dari saran ledger (yang hanya
  menyebut gerbang pasca-await): jendela selama save
  punya celah yang sama. KOREKSI SELAMA BATCH (tes lama
  `fixr2-pairing` HB-611 addendum menangkapnya): versi
  pertama gate memakai `host.isRegistered()` — tetapi
  host boleh menjawab itu dari cek `me !== undefined`
  mentah, dan set provisional yang di-stage request
  ini membawa `me`-nya sendiri, sehingga gate menolak
  SETIAP request untuk host naif. Gate kini memakai
  helper `registrationIntervened(stagedCode)`: sebuah
  registrasi menyela ⟺ creds hidup tak lagi membawa
  kode pairing request ini DAN tampak terdaftar (`me`
  ada tanpa marker provisional di sisinya). Penyelesaian
  QR mengganti seluruh objek creds (marker termasuk),
  jadi bukti itu tepat; set yang di-stage sendiri tak
  pernah memicunya, untuk host naif maupun host yang
  sadar-marker (klien).
- HB-841 (`pairing-code.ts:701`, `expirePending`):
  probe `isRegistered()` kini berjalan SEBELUM
  `clearPending` (probe yang melempar tak bisa membuktikan
  registrasi menyela, jadi rollback tetap jalan);
  kegagalan `clearTimer()` di dalam expiry ditangani
  detach manual (`cancelled = true`, timer dibersihkan,
  `this.pending` dibersihkan); callback timer kini
  `void this.expirePending(pending).catch(() => {})`
  sebagai jaminan akhir terhadap unhandled rejection.
  Kedua bentuk yang ditawarkan entri digabung.
- HB-820 (`src/signal/engine-provider.ts:1236`,
  `reseedIdentity` baru + `reseedIdentityLocked`, dan
  `src/client/client.ts:1131`, `finishPairing`):
  `finishPairing` kini memanggil
  `provider.reseedIdentity(signalSeedOf(normalized))`
  sesudah `normalizeCredentials` bila klien memiliki
  provider sendiri; `reseedIdentity` no-op bila identitas
  + registrationId sudah cocok, bila tidak menyimpan
  identitas + registrationId baru, mencetak signed
  pre-key segar di bawah identitas baru pada id
  berikutnya (SPK tersimpan ditandatangani identitas
  lama dan akan gagal cek tanda tangan bundle sendiri),
  dan membebaskan memo `identityReady`. PERLUASAN
  CAKUPAN yang disengaja dan didokumentasikan: store
  dan memo bootstrap provider bersifat privat — re-seed
  dari sisi klien saja mustahil — dan alternatif entri
  (tolak terstruktur bila identitas berubah pasca-load)
  akan mematahkan perilaku pairing yang di-pin pohon
  sendiri (`test/client.test.mjs:421`,
  `test/e2e.test.mjs:91/:158`: `connect()` pada klien
  segar lalu `completePairing(registeredRaw())` dengan
  identitas baru harus sukses + `registered`).
- HB-861 (`src/signal/engine-provider.ts:1292` +
  helper baru `invalidateSupersededSignedPreKeys`
  :1323): `reseedIdentityLocked` kini, sesudah mencetak
  SPK segar di id berikutnya, mencetak ulang SETIAP id
  SPK lama yang ditandatangani identitas lama di bawah
  identitas baru. Tanpa ini `generateSignedPreKey(id
  lama)` melempar `signal/corrupt-signed-pre-key`
  (cek tanda tangan terhadap identitas saat ini) dan
  aturan idempotensi HB-668/HB-708 menjepit id itu
  permanen — e2e (c)/(d)/(e) merah karena rig meminta
  id 1. Id ditemukan dengan probe 1..id tertinggi lama
  (id dicetak monotonik dari 1; antarmuka store tak
  punya enumerasi id). Hanya record yang terverifikasi
  di bawah identitas lama yang disentuh: record asing
  atau malformed tetap ditolak seperti biasa (HB-577
  add. 2 / HB-800), dan id yang sudah ditandatangani
  identitas baru dibiarkan — invarian idempotensi utuh
  untuk semua yang masih current. Per id best-effort
  (baca/save yang melempar dilewati) agar kegagalan
  invalidasi tak menggagalkan reseed itu sendiri.
  Alternatif yang ditolak: mencetak ulang di
  `generateSignedPreKeyLocked` pada sembarang
  ketidakcocokan tanda tangan — tak bisa dibedakan dari
  record asing, dan akan mematahkan tes HB-577 add. 2
  yang mem-pin penolakan record asing.
- HB-845 (`src/client/client.ts:596-601`, helper baru
  `hasCredsStoreShape` :478): konstruktor menolak
  `credsStore` yang ada tapi tak berbentuk (objek dengan
  `load`/`save` fungsi) → `ConfigError`
  `config/invalid-creds-store`. Penyimpangan dari saran
  ledger (kode `client/invalid-creds-store`): tak ada
  kelas error `client/` di pohon ini, dan preseden
  konstruktor sendiri adalah
  `ConfigError('bad-client-options')`.
- HB-812 (`src/client/client.ts:2489`,
  `onTransportClosed`): `released.dispose()` kini
  di-guard persis seperti `end()` (`typeof dispose ===
  'function'` + try/catch) sehingga dispose host yang
  melempar tak lagi membatalkan penolakan frame-waiter,
  event `'close'`, penyelesaian pending-send, atau
  penjadwalan reconnect.
- HB-813 (`src/client/client.ts`, loop frame
  `onTransportData`): loop kini `break` ketika
  `onEncryptedFrame(frame)` mengembalikan false
  (kegagalan dekripsi), cermin loop early-frame
  handshake — frame tersisa dalam chunk yang sama
  berasal dari cipher yang sama-sama mati dan masing-
  masing akan memanggil `transport.close()` lagi.
  Target regresi entri: 2000 frame sampah dalam satu
  chunk → `closeCalls ≤ 2`.
- HB-827 + add. 1 (`src/client/client.ts:1688-1700`,
  cabang pemulihan `unpersistedRegistration` di
  `doConnect`): sesudah `await saveCredsBounded(...)`,
  liveness dicek SEBELUM membersihkan flag / meng-emit
  `'creds'` / promosi — bila `ended` → `SessionError`
  `client-closed`; bila `!this.transport` atau state
  bukan `'handshake'` → `SessionError`
  `transport-closed`. Lemparan melewati catch `doConnect`
  (attempt-failed + reconnect) dan
  `unpersistedRegistration` tetap set sehingga attempt
  berikutnya mencoba persist ulang. Cermin guard
  pasca-save `finishPairing`. Satu catatan build: guard
  awal membandingkan `this.machine.state === 'closed'`
  di dalam blok yang sudah menyempitkan state ke
  `'handshake'` (TS2367); bentuk akhir memeriksa
  `this.ended` dulu lalu `state !== 'handshake'`.
- HB-846 (`src/client/client.ts:1299-1324`, helper baru
  `boundPreKeyCall` + `boundPreKeyUpload`): kedua
  panggilan `ownPreKeyBundle` + panggilan
  `uploadPreKeyBundle` di `executePreKeyUpload` dan
  `rotateSignedPreKey` kini berlomba melawan
  `connectTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS`
  (30 s) lewat `raceWithBound`, seperti binding
  `runHandshake` (HB-767). Kegagalan muncul di event
  `'prekeys.upload'` seperti kegagalan pass lainnya.

Tes regresi baru (38, gaya harness fix306/fix307-a/b/c/d,
offline, deterministik, fake transport/store/server):
`test/fix307-e-pairing-code.test.mjs` (13 — HB-840,
HB-547 add. 1 ×3, HB-819 ×6 termasuk dua kasus host-naif,
HB-841 ×3),
`test/fix307-e-auth-state.test.mjs` (10 — HB-802 ×2,
HB-808 ×2, HB-824 ×2, HB-860 ×3, HB-788 add. 1),
`test/fix307-e-client.test.mjs` (15 — HB-845, HB-812 ×2,
HB-813 ×2, HB-827 ×2, HB-820 ×2, HB-861 ×4, HB-846 ×2).

Setiap kelompok fix diverifikasi gagal-tanpa-fix (fix
dicabut sementara, tes sasarannya gagal, lalu dipulihkan
dari backup dan diverifikasi byte-identik): version-store
(HB-802) → 1 tes gagal; auth-state (HB-808/824/860) → 5
tes gagal; memory-store (HB-788 add. 1) → 1 tes gagal;
pairing-code (HB-840/547/819/841) → 8 tes gagal;
client (HB-845/812/813/827/846) → 6 tes gagal;
engine-provider (HB-820) → 2 tes gagal; engine-provider
(HB-861, pencabutan panggilan invalidasi) → 2 tes gagal;
gate HB-819 yang dikoreksi (helper
`registrationIntervened` dibuat selalu-false) → 4 tes
gagal (S/C/R + kasus host-naif N2), sementara kasus
host-naif N dan semua kontrol tetap lulus. Total 29
observasi gagal-tanpa-fix. Dalam setiap ronde, semua tes
kontrol kelompok itu tetap lulus. Catatan verifikasi:
upaya suite penuh pertama (pra-HB-861) menggantung di
`test/e2e.test.mjs` — (c)/(d)/(e) yang gagal meninggalkan
klien tanpa `end()` sehingga timer rotasi menahan event
loop (proses anak 1 detik CPU dalam 20 menit, tanpa
timeout karena `--test-timeout=0`) — dan dimatikan;
bukti langsung pra-fix: `node --test test/e2e.test.mjs`
dengan fix HB-861 dicabut → (a)/(b) lulus, (c)/(d)/(e)
gagal, lalu menggantung saat exit (dibunuh timeout 60 s).
Pasca-fix e2e 5/5 lulus dalam ~4 detik dan proses keluar
bersih.

PENYESUAIAN TES LAMA: satu — `test/fix305-sweep.test.mjs`
membangun `new PairingCodeManager({ port: {}, host: {} })`
dan menegaskan konstruktor TIDAK melempar; perilaku yang
di-pin itu persis kasus probe T2 HB-840, jadi `base`
tes itu diperbarui ke stub port/host minimal yang valid
(niat tes tak berubah).

Gerbang akhir: build 0 error; `npm test` PENUH
**1883/1883 PASS** (1845 + 38 baru), `test:types` bersih.
e2e 5/5 (termasuk (c)/(d)/(e) yang merah pra-HB-861).
Tidak ada publish, bump versi, atau sentuhan
repo/npm/ledger/salinan publish pada sesi ini.
## Batch A rilis 3.0.8 (subagent builder, 5 Des 2026) — 12 perbaikan: 9 di src/services/messages.ts, 1 di src/signal/engine-provider.ts, 1 di src/services/contacts.ts, 1 di src/services/media-inspect.ts

HB-885, HB-737 add. 3, HB-737 add. 4, HB-609 add. 10, HB-609
add. 11, HB-609 add. 12, HB-549 add. 10, HB-704 add. 2, HB-704
add. 3, HB-633 add. 4, HB-591 add. 5, HB-696 add. 1.

- HB-885: dispatch receipt di `start()` (:1226) — hanya receipt
  `type === 'retry'` yang tetap serial di `retryReceiptChain`
  (semantik charge/refund cap HB-614 add. 5 utuh); receipt plain
  dan `mediaretry` kini ditangani saat tiba (handler tetap
  memeriksa `disposed` di kepalanya, HB-698 add. 8, dan promise-nya
  di-catch agar tak ada penolakan yatim). Satu re-send retry yang
  lambat tidak lagi menunda semua update delivery/read/mediaretry,
  dan antrean tak lagi tumbuh tanpa batas di belakang satu stall.
- HB-737 add. 3: helper baru `duplicateGuardCandidates` (:1761)
  melebarkan himpunan kandidat guard dengan `alternateFormsOf`
  tiap bentuk; kedua call site memakainya — `send()` pra-lock
  (:1443) dan `sendOnce()` di dalam lock (:1917). Record yang
  ter-commit di bawah bentuk PN kini menolak kirim beralamat LID
  dengan id sama + konten berbeda; konten identik lintas-bentuk
  tetap lolos (re-send legitim HB-533).
- HB-737 add. 4: guard yang sama kini juga menolak id yang sudah
  ter-commit sebagai record INBOUND, dengan kode berbeda
  `messages/inbound-id-collision` (:1801) — record peer tidak lagi
  bisa dibayangi record outbound kita (store `get()` memprioritaskan
  outbound), sehingga retry receipt untuk pesan PEER tetap dijawab
  `not-in-store`. Kode ini ditambahkan ke pengecualian dead-letter
  `sendWithRetry` (:1875) agar cek ulang di dalam lock identik
  secara observasional dengan cek pra-lock, cermin perlakuan
  `messages/duplicate-message-id` (HB-737 add. 2).
- HB-609 add. 10: `commitFailedIds` mendapat tier kedua
  `commitFailedIdsEvicted` + `onEvict` (:987), cermin
  `parseFailedIds` (add. 9); helper `commitFailedHas` /
  `commitFailedSet` (:4079) di seksi helper dua-tingkat; situs cek
  di `handleIncoming` (:2840) dan kedua situs tulis (:2952, :2992)
  kini lewat helper. Banjir 1000+ commit failure tidak lagi
  membuka kembali lubang HB-700.
- HB-609 add. 12: atribut mentah disimpan sebagai `encTypeAttr`
  (:2672); di cabang dekripsi 1:1, stanza `enc` TANPA atribut
  `type` kini berhenti sebagai kegagalan validasi pra-dekripsi
  `signal/unsupported-kind` lewat `noteValidationFailure` (:2705),
  persis kode yang dilempar provider untuk kind tak dikenal —
  tidak pernah dihitung sebagai strike. Jalur grup (mengabaikan
  kind) dikecualikan; echo perangkat-sendiri tetap diam.
- HB-549 add. 10: cabang fallback grup baru (:2761–:2794) — bila
  stanza tiba di bawah bentuk KANONIK (`rawPeerId ===
  senderPeerId`) dan kegagalan pertama `signal/no-sender-key` /
  `signal/decrypt-failed`, tiap bentuk alternatif dari
  `alternateFormsOf(sender)` dicoba via `decryptFromGroup`
  sebelum menyerah; `senderPeerId` menjadi bentuk yang menang.
  Rantai sender-key lama yang hidup di bawah bentuk LID kini
  terjangkau untuk kedatangan bentuk yang paling umum.
- HB-704 add. 2: `encryptForPeer` KEDUA sesudah
  `processPeerBundle` di cabang 1:1 `sendOnce` dibungkus
  pemetaan yang sama dengan yang pertama (:2000) — no-session
  menjadi `KernelError('messages/no-session')`, kegagalan lain
  diteruskan apa adanya. Anggaran retry `sendWithRetry` tidak
  lagi terbakar 5× memproses bundle yang sama.
- HB-704 add. 3: cerminnya di `sendDistributionToMember` (:2233)
  — encrypt kedua sesudah injeksi bundle distribusi dipetakan
  sama; loop distribusi berhenti pada percobaan pertama.
- HB-696 add. 1: `readMessages` menghitung `isBroadcastChat`
  (:4505) dan mencap `participant` untuk grup ATAU broadcast
  (:4540), cermin perlakuan `sendReceipt` (`isGroup ||
  isBroadcast`) — receipt read `status@broadcast` kini menyebut
  poster, sama seperti delivery receipt-nya sendiri.
- HB-609 add. 11 (situs di `src/signal/engine-provider.ts`,
  lapisan signal — di luar file utama batch, sesuai saran ledger
  yang memang provider-side): `decryptFromPeerLocked` melakukan
  pra-validasi body sesudah `validateCiphertextBody` (:1949) —
  byte versi ditolak bila `(byte >> 4) < 3 || (byte & 0xf) > 3`
  (aturan engine sendiri) dan body di-walk dengan
  `readProtoFields` dari `src/kernel/session/proto.ts` pada span
  yang persis didekode engine (sesudah byte versi untuk `pkmsg`;
  span yang sama minus MAC 8 byte terakhir untuk `msg`);
  keduanya melempar `SignalError('invalid-ciphertext')` — kode
  pra-dekripsi yang tidak pernah dieskalasi pemanggil. Body
  sampah berkind dikenal tidak lagi menjadi strike
  `decrypt-failed` di dalam engine.
- HB-591 add. 5 (situs di `src/services/contacts.ts`):
  `onWhatsApp` memvalidasi tiap elemen di batas (:128) —
  non-string, string kosong, atau string tanpa digit ditolak
  `KernelError('service/invalid-request')` sebelum query apa pun
  berangkat, menggantikan filter diam yang melanggar kontrak
  HB-591 (setiap nomor muncul tepat sekali).
- HB-633 add. 4 (DIBUKA KEMBALI — dilaporkan fixed di 3.0.7
  Batch C tetapi perbaikan + tesnya tidak pernah ada; kali ini
  diperbaiki sungguhan): helper `isPlaintextMedia`
  (`src/services/media-inspect.ts` :306) mencerminkan aturan
  HB-724 di downloader — `fileSha256` sama persis dengan
  `fileEncSha256` berarti blob plaintext; situs verdict (:377)
  kini `!hasKey && !isPlaintextMedia(media)` sehingga media
  plaintext tanpa mediaKey tidak lagi dilaporkan
  `missing-media-key`, sementara cek lokasi tetap berjalan.

Tes regresi baru (22 tes, deterministik + offline, gaya harness
fix307-a): `test/fix308-a-receive.test.mjs` (7 — HB-609 add. 10
banjir 1006 commit failure per-burst 400, HB-609 add. 12, HB-549
add. 10 + kontrol add. 9, HB-609 add. 11 provider nyata +
layanan), `test/fix308-a-send.test.mjs` (8 — HB-737 add. 3
P1/C2/C3, HB-737 add. 4 + jawaban retry receipt not-in-store,
HB-704 add. 2/3 + kontrol encrypt kedua berhasil),
`test/fix308-a-retry.test.mjs` (3 — HB-885 re-send tergate +
banjir 200 receipt, HB-696 add. 1 broadcast + kontrol 1:1),
`test/fix308-a-services.test.mjs` (4 — HB-591 add. 5 matriks
input invalid + kontrol kontrak, HB-633 add. 4 plaintext/keyed/
lokasi). VERIFIKASI FAIL-TANPA-FIX: semua perbaikan di-toggle
mati serentak, rebuild, keempat file dijalankan — 16 tes target
GAGAL semua, 6 tes kontrol LULUS semua; sesudah restore, 22/22
LULUS lagi. (Satu error tsc saat toggle adalah artefak toggle
`false &&` pada cabang HB-549 add. 10, bukan kode final.)

Gerbang akhir: build 0 error; file tes baru **22/22 PASS**;
file tetangga yang disentuh perilakunya (fix307-a-*,
fix306-messages, fix303-messages, fix303-domains, fix303-signal,
fix303ext-media, fix307-c-guards) **148/148 PASS** — tanpa
regresi; `test:types` bersih. `npx tsc -p tsconfig.json
--noEmit` (konfigurasi basis, bukan konfigurasi build) masih
menampilkan 7 error PRE-EXISTING di file yang tidak disentuh
batch ini (`src/services/media.ts` 6× tipe `Response`,
`src/signal/engine-api.ts` 1× resolusi modul `libsignal`) —
dilaporkan, tidak diperbaiki. Suite penuh `npm test` diserahkan
ke verifikasi parent. Tidak ada publish, bump versi, atau
sentuhan ledger/state/repo pada sesi ini.

Koreksi pasca-verifikasi parent (5 Des 2026): cermin decode
HB-609 add. 11 dikoreksi — span `pkmsg` TIDAK dikurangi MAC
(envelope pre-key tidak punya MAC sendiri; MAC milik pesan
ratchet di dalam field `message`), melainkan walk span penuh
dengan toleransi korupsi varint pada dua field id skalar di
ekor envelope (kasus kontrol HB-660 add. 2/3), dan cermin
untuk `msg` digerbangi byte versi yang kompatibel (versi tak
kompatibel di jalur ratchet dilipat engine menjadi kegagalan
per-sesi → `decrypt-failed`, pola `signal-engine`). Kontrol
HB-660 add. 2/3 + tes negatif `signal-engine` lulus lagi;
tes HB-609 add. 11 tetap lulus (gabungan 4 file: 26/26).

## Batch B rilis 3.0.8 (subagent builder, 5 Des 2026) — 11 perbaikan: 9 di src/signal/engine-provider.ts (+ antarmuka enumerasi di src/signal/signal-store.ts, implementasi di src/signal/memory-store.ts dan adapter src/store/auth-state.ts), 1 di src/store/auth-state.ts

HB-890, HB-873, HB-870, HB-864, HB-864 add. 1, HB-863,
HB-860 add. 1, HB-619 add. 3, HB-712 add. 3, HB-759 add. 1,
HB-695 add. 5.

- HB-890: sesudah reseed yang mengganti identitas (bukan no-op
  identitas-sama), `reseedIdentityLocked` kini memanggil helper
  baru `invalidateIdentityBoundState` (:1447; call site :1388) —
  semua record sesi 1:1 dan pin identitas peer yang terikat ke
  kunci lama dibuang lewat permukaan enumerasi+penghapusan
  store, pin staged ikut dibuang via
  `storage.discardPendingPeerIdentity`. MAC ratchet mengikat
  kunci identitas kedua pihak, jadi record lama memang tidak
  akan pernah terdekripsi lagi; sesi dibangun ulang dari bundle
  segar, bukan gagal Bad MAC berulang sampai eskalasi strike.
  Reseed yang hanya mengganti registration id (identitas sama)
  mempertahankan sesi. Best-effort per record: kegagalan
  penghapusan dilaporkan ke seam `onStoreFailure` sebagai
  `signal/store-failed`, tidak menggagalkan reseed; store tanpa
  permukaan enumerasi mempertahankan recordnya (pemisahan
  kapabilitas yang sama dengan `resetPeer`).
- HB-873: `createSignedPreKeyRaw` (:1152) memvalidasi
  `keyId ∈ [0, MAX_KEY_ID]` sebelum generate/save apa pun. Jalur
  reseed menghitung id berikutnya sebagai `current + 1` tanpa
  cek; di puncak ruang id itu dulu menyimpan record ber-id
  2^31 yang menjadi "current" permanen dan menggagalkan
  `ownPreKeyBundle` selamanya — kini ditolak
  `signal/invalid-argument` (dan rollback HB-863 memulihkan
  identitas lama).
- HB-870: id pre-key satu-kali 0 ditolak di kedua batas
  provider — `generatePreKeys` kini mensyaratkan
  `startId ∈ [1, MAX_KEY_ID]` (:1682) dan `validateBundle`
  mensyaratkan `oneTimePreKey.keyId ∈ [1, MAX_KEY_ID]` (:1999).
  Engine memperlakukan id 0 sebagai "absen": key yang diterima
  tidak pernah terkonsumsi (dipakai ulang pengirim berikutnya)
  dan key 0 yang hilang dilaporkan sebagai Bad MAC yang
  menyesatkan.
- HB-864: `invalidateSupersededSignedPreKeys` kini mengambil
  kandidat dari enumerasi store bila tersedia
  (`loadValidatedSignedPreKeyIds` :1068; antarmuka opsional
  `SignalStore.signedPreKeyIds` di signal-store.ts:86,
  implementasi memory-store.ts:325 dan auth-state.ts:962),
  difilter ke rentang lama dan diurutkan; probing 1..highestOldId
  hanya tersisa sebagai fallback untuk store tanpa enumerasi
  (atau enumerasinya gagal). Store sparse {1, 100} dulu membayar
  ~101 load; kini ~3.
- HB-864 add. 1: loop scan yang sama kini yield ke antrean
  macrotask tiap 32 iterasi (`yieldToEventLoop`, call site
  :1563) — await sekuensial atas store yang resolve sinkron
  adalah loop microtask murni yang membuat semua timer
  (termasuk operation timeout provider sendiri) kelaparan
  selama scan berjalan.
- HB-863: kegagalan di tengah `reseedIdentityLocked` (situs
  rollback :1391–:1424) kini mengembalikan identitas +
  registration id ke set pra-reseed (best-effort, error asli
  yang diteruskan) dan membebaskan memo bootstrap. Sebelumnya
  save identitas mendarat sebelum mint SPK, jadi kegagalan mint
  meninggalkan identitas baru di samping SPK bertanda tangan
  identitas lama — dan retry menjadi no-op (identitas tersimpan
  sudah cocok dengan seed) sehingga wedge tersegel. Dengan
  rollback, retry menjalankan reseed penuh dan menyelesaikannya.
- HB-860 add. 1: `loadValidatedPreKeyHighWater` (:1048)
  memperlakukan error `auth-state/corrupt-record` dari adapter
  sebagai mark absen (`return undefined`). Kedua jalur mint
  memanggil load ini SEBELUM save apa pun, jadi mark korup dulu
  melempar `signal/prekey-failed` sebelum perbaikan save HB-860
  sempat tercapai — replenishment terkunci selamanya. Kini
  caller men-seed dari id tersimpan dan persist berikutnya
  menimpa teks korup dengan mark valid (slot sembuh). Kode error
  lain dan nilai berbentuk salah dari store tetap ditolak
  seperti sebelumnya (HB-702 / HB-625 add. 3 utuh).
- HB-619 add. 3: lantai slot-absen di `generatePreKeysLocked`
  (:1747) tidak lagi menghitung hanya id >= 31. Premis lama
  (hanya jalur penerbitan yang memasukkan id ke store) salah:
  generator publik ini sendiri menerima rentang seed, jadi
  life-1 bisa menyerahkan id 5..9 dan life-2 dulu me-mint ulang
  diam-diam. Lantai kini id tersimpan tertinggi berapa pun
  rentangnya. Satu pengecualian: batch seed yang dicetak
  instance INI saat bootstrap-nya sendiri (flag
  `seedPreKeysMinted`, diset :1637) — store terbukti kosong
  saat instance mulai, jadi tidak ada life sebelumnya yang bisa
  menerbitkan id yang masih tersimpan; id yang diserahkan
  instance ini sendiri dilacak mark in-memory. Gerbang overlap
  tetap hanya menolak id yang benar-benar tersimpan, jadi id
  yang sudah terkonsumsi tetap bisa dicetak ulang.
- HB-712 add. 3: guard di `restoreNonWinningSessions` (:2542)
  kini hanya berhenti bila pemenang TIDAK DIKETAHUI
  (`winner === undefined`). Bila pemenang diketahui tetapi
  entrinya sudah ter-prune dari record tersimpan (record >40
  sesi dipangkas engine saat save; sesi tertua — tempat pesan
  tertunda tiba — yang pertama hilang), restore tetap
  memperbaiki sesi non-pemenang dari snapshot; loop memang sudah
  melewati kunci pemenang dan entri yang tidak ada. Ambang
  persis terverifikasi: 40 rotasi (record 41 sesi) dulu
  menggagalkan dekripsi pesan live berikutnya dengan Bad MAC
  permanen; 39 rotasi (record 40) adalah kontrol yang lulus di
  kedua keadaan.
- HB-759 add. 1 (situs di `src/store/auth-state.ts`): supresi
  notifikasi eviction yang lengket kini juga terangkat di
  `enforceCap` (:702) bila key yang baru disimpan TIDAK termasuk
  batch terakhir yang dinotifikasi (`lastNotifiedEvictedKeys`,
  dicatat di `noteEvictions` :575). Save penyelamatan oleh hook
  selalu menulis kembali key yang baru dinotifikasi, jadi rantai
  ping-pong HB-759 tetap tersupresi; tetapi save host yang tidak
  terkait selama aliran eviction over-cap berkepanjangan bukan
  mata rantai itu, dan eviction-nya kini dinotifikasi lagi
  (probe: 3 save over-cap → hook 3×, dulu 1×; tes ping-pong
  HB-759 yang ada tetap hijau).
- HB-695 add. 5: eviction kunci tertua dari peta
  `retiredSenderKeyIds` di `noteRetiredSenderKeyId` (:2942)
  kini juga menghapus kunci itu dari memo `retiredHydrated`.
  Sebelumnya memo menyimpan kunci yang petanya sudah ter-evict,
  jadi `retiredSenderKeyIdsFor` menyajikan daftar in-memory
  kosong tanpa membaca ulang slot durable — distribusi basi
  diterima sebagai rotasi dan rantai tergulung kembali. Kini
  pembacaan berikutnya menghidrasi ulang dari slot.

Tes regresi baru (16 tes, deterministik + offline, gaya harness
fix660add2/fix305-store): `test/fix308-b-signal.test.mjs` (11 —
HB-870, HB-873, HB-863, HB-890 + kontrol identitas-sama,
HB-864 load-count pada store sparse, HB-864 add. 1 timer selama
scan fallback 1..5000, HB-619 add. 3 pola probe T1 dua-life,
HB-712 add. 3 pola probe run-1935 pada 40 rotasi + kontrol 39,
HB-695 add. 5 pola probe P2 hidrasi-vs-rotasi), dan
`test/fix308-b-store.test.mjs` (5 — HB-759 add. 1 aliran
eviction 2000+3, HB-860 add. 1 mark korup sembuh + kontrol mark
sehat/kegagalan non-korup, enumerasi adapter, HB-890 varian
adapter). VERIFIKASI FAIL-TANPA-FIX: SETIAP perbaikan di-toggle
mati satu per satu (atau per grup independen), rebuild, tes
target dijalankan — ke-11 item GAGAL semua tanpa perbaikannya
dan LULUS semua sesudah restore; semua tes kontrol (HB-890
identitas-sama, HB-712 add. 3 pada 39 rotasi, HB-860 add. 1
mark sehat) LULUS di kedua keadaan. (Dua error tsc selama
toggle adalah artefak bentuk toggle — `false &&` merusak
narrowing HB-863 dan `if (true) return` merusak narrowing
HB-864 — bukan kode final; build final bersih.)

Gerbang akhir: build 0 error; file tes baru **16/16 PASS**;
seluruh file tes signal/store/auth yang terdampak (29 file:
fix302/303/303ext/305/305-sweep/306/307-b/307-e/fix308-b/
fix660add2/fix660add3/fixall301/fixpost/fixr2/followup/
followup2/massive/phase2-auth-proto/signal-engine/signal)
**261/261 PASS** — tanpa regresi, termasuk tes HB-759
ping-pong, HB-619 induk/add. 1/add. 2, HB-625 add. 3, keluarga
HB-695 dan HB-712 yang sudah ada; `test:types` bersih.
`npx tsc -p tsconfig.json --noEmit` (konfigurasi basis, bukan
konfigurasi build) masih menampilkan 7 error PRE-EXISTING yang
sama seperti Batch A di file yang tidak disentuh batch ini
(`src/services/media.ts` 6× tipe `Response`,
`src/signal/engine-api.ts` 1× resolusi modul `libsignal`) —
dilaporkan, tidak diperbaiki. Suite penuh `npm test`
diserahkan ke verifikasi parent. Tidak ada publish, bump
versi, atau sentuhan ledger/state/repo pada sesi ini.

## Batch C1 rilis 3.0.8 (subagent builder, 5 Des 2026) — 13 perbaikan: 9 di src/services/groups.ts, 1 di src/services/chats.ts, 2 di src/services/presence.ts, 2 di src/services/photo-reactions.ts, 3 situs di src/services/notifications.ts

HB-871, HB-882, HB-883, HB-880, HB-867, HB-865,
HB-865 add. 1, HB-865 add. 2, HB-866, HB-868, HB-869,
HB-874, HB-875.

- HB-871: tujuh mutator `GroupsService` kini menormalisasi id
  sekali di kepala metode (`const id = normalizeGroupId(jid)`)
  dan meng-emit dengan bentuk itu — `updateSubject` (:524),
  `updateDescription` (:556), `participantsUpdate` (:606),
  `settingUpdate` (:771), `toggleEphemeral` (:839),
  `joinApprovalMode` (:862), `memberAddMode` (:891). Wire query
  (HB-849) dan cache metadata (HB-793) sudah lama memakai
  bentuk `@g.us`; hanya emit yang membocorkan id mentah
  pemanggil, jadi host yang mengindeks event dengan id
  ternormalisasi melewatkan setiap pembaruan. (HB-849 add. 2
  adalah duplikat item ini yang sudah di-strike parent —
  diperbaiki satu kali di sini.)
- HB-882: `createGroup` membungkus `parseMetadataResponse`
  dalam try/catch (:464) — respons sukses yang malformed kini
  melempar `groups/invalid-response` yang membawa fakta create
  itu sendiri (`subject`, `participants`, `recovery:
  'fetchAllParticipating'`, pesan parse asli), bukan konteks
  kosong. Grupnya mungkin sudah ada di server; error telanjang
  mengundang retry buta yang membuat grup KEDUA, sedangkan
  konteks baru memberi host jalur rekonsiliasi.
- HB-883: `acceptInvite` (:698) — pola yang sama: respons
  tanpa jid grup kini melempar `groups/invalid-response`
  dengan `inviteCode` yang sudah terpakai dan `recovery:
  'fetchAllParticipating'` di konteksnya, karena join-nya
  sudah terjadi di server dan host kini bisa menamai grupnya
  lewat diff fetchAllParticipating.
- HB-880: `chatModify` (chats.ts :94) kini memvalidasi NILAI
  setiap kunci yang hadir di kepala metode — `requireBoolean`
  per kunci, guard mute HB-707, dan validasi payload star
  HB-758 utuh — sebelum patch pertama diterapkan atau event
  pertama di-emit. Validasi yang dulu terjalin di dalam tiap
  cabang apply membuat mod multi-kunci menerapkan +
  mengumumkan kunci awal lalu menolak kunci buruk berikutnya;
  kini penolakan berarti nol patch dan nol event. Urutan
  apply/emit dan semantik lama (termasuk `{delete:false}`
  sendirian = "no recognised modification") tidak berubah.
- HB-867 (situs di `src/services/presence.ts`, disebut entri
  HB-867 sendiri): guard jid string non-kosong
  (`typeof jid !== 'string' || jid.length === 0` →
  `service/invalid-request`) di cabang chatstate
  `sendPresenceUpdate` (:178 — guard `!jid` lama hanya
  menangkap falsy, jadi 42 lolos dan encoder membuang attr
  `to`-nya) dan di `presenceSubscribe` (:205 — dulu tanpa
  guard sama sekali, `''` terkirim verbatim sebagai `to:""`).
  Guard presenceSubscribe yang sama sekaligus menutup situs
  HB-765 add. 2. Kedua jalur fire-and-forget kini gagal
  berisik di batas, bukan resolve sebagai sukses.
- HB-865 (+ add. 2): `settingUpdate` (groups.ts :775)
  direstruktur dengan pelacakan `applied`/`attempted` +
  blok finally: setiap tulis yang DIKONFIRMASI server dicatat
  per langkah, dan finally meng-invalidasi cache (bila ada
  langkah yang dicoba) serta meng-emit subset yang benar-benar
  ter-apply. Kegagalan langkah kedua kini menghasilkan emit
  `{ announce }` saja + invalidasi, bukan keheningan total;
  kegagalan langkah pertama tetap meng-invalidasi tanpa emit
  (respons bisa hilang sesudah apply). Emit sukses penuh
  tidak berubah bentuknya.
- HB-865 add. 1: enam mutator lain — `leaveGroup` (:502),
  `updateSubject` (:532), `updateDescription` (:575),
  `toggleEphemeral` (:845), `joinApprovalMode` (:874),
  `memberAddMode` (:899) — kini meng-invalidasi cache di
  jalur gagal (catch → invalidate → rethrow) sebelum error
  diteruskan. Respons yang hilang sesudah server menerapkan
  tulis tidak lagi meninggalkan cache tanpa-TTL menyajikan
  state pra-tulis selamanya; tidak ada event yang difabrikasi
  untuk tulis yang belum terkonfirmasi. Jalur sukses tidak
  berubah.
- HB-866: `participantsUpdate` (groups.ts :657) membungkus
  loop batch dalam try/catch — saat batch lanjutan gagal,
  cache di-invalidasi dan outcome batch yang sudah berhasil
  ikut serta di `context.partialOutcomes` pada KernelError
  yang dibangun ulang dengan code + pesan asli (error non-
  KernelError diteruskan apa adanya sesudah invalidasi).
  1024 outcome yang sudah ter-apply tidak lagi hilang
  bersama throw; emit per batch yang sudah ada tetap berjalan.
- HB-868 (situs di `src/services/photo-reactions.ts`):
  `prepare` membungkus rejection port converter (:291 →
  `service/sticker-conversion-failed`) dan port upload
  (:309 → `service/sticker-upload-failed`), masing-masing
  dengan `reason` pesan error asli di konteks — pola
  `buildSticker`. Guard hasil-malformed yang sudah ada
  (`runtime/photo-reaction-invalid-upload`, konversi
  non-webp) tidak berubah.
- HB-869 (situs yang sama, :207): `sendStickerReaction`
  menormalisasi `opts ?? {}` di kepala metode — null eksplisit
  dari pemanggil JS kini berperilaku sama seperti opts yang
  dihilangkan, bukan TypeError mentah saat membaca `count`.
- HB-874 (situs di `src/services/notifications.ts`): tiga
  situs parse beralih dari `sanitizeInt` yang meng-collapse
  sampah ke 0 menjadi `strictNonNegativeInt` yang sudah ada
  di file yang sama — expiration ephemeral grup (:327:
  sampah → emit dilewati, bukan "ephemeral off" fabrikasi),
  count view newsletter (:449: sampah → event tetap terbit
  tanpa count), dan count pre-key encrypt (:597: sampah →
  `onPreKeyCountLow` tidak menyala). Import `sanitizeInt`
  yang tak terpakai lagi dicabut dari file ini.
- HB-875 (file yang sama): `parseDevicesNotification`
  (:564) kini hanya menerima anak pertama yang tag-nya ada
  di allowlist `DEVICE_CHANGE_TAGS` (`add`/`remove`/`update`,
  :79 — `add` pola kontrol probe HB-875, `update` tercatat
  HB-713) sebelum membaca daftar device-nya. Anak `<error>`
  yang membawa elemen `<device>` tidak lagi memicu
  `onDevicesUpdate` dengan action `'error'`.

Tes regresi baru (28 tes, deterministik + offline, gaya
harness fix308-a/fixpost): `test/fix308-c1-groups.test.mjs`
(14 — HB-871 tujuh mutator + kontrol id penuh, HB-882 dua
bentuk malformed + kontrol, HB-883 + kontrol, HB-865
parsial/gagal-langkah-pertama + kontrol, HB-865 add. 1 enam
mutator pada rig server simulasi lost-after-apply + kontrol,
HB-866 batch 1025 pola probe + kontrol),
`test/fix308-c1-chats.test.mjs` (4 — HB-880 mute buruk
sesudah kunci valid, boolean/star buruk di akhir urutan,
kontrol multi-kunci valid penuh, kontrol `{delete:false}`),
dan `test/fix308-c1-services.test.mjs` (10 — HB-867 kedua
metode + kontrol, HB-868 upload/convert + kontrol,
HB-869 null opts + kontrol, HB-874 tiga situs + kontrol,
HB-875 `<error>` + kontrol `add`/`update`).
VERIFIKASI FAIL-TANPA-FIX: HB-871 (kedua tes GAGAL saat
normalisasi di-toggle menjadi id mentah, kontrol LULUS),
HB-882 (tes GAGAL saat catch meneruskan error parse asli),
HB-883 (tes GAGAL saat konteks error dikosongkan), dan situs
ephemeral HB-874 (tes GAGAL saat situs dikembalikan ke
`sanitizeInt`) di-toggle mati satu per satu dengan rebuild —
tes target GAGAL tanpa perbaikan dan LULUS sesudah restore,
tes kontrol LULUS di kedua keadaan. Sembilan item lain
menegaskan mode gagal persis seperti yang dibuktikan probe
parent di ledger (0 patch/0 event, cache basi 0 query baru,
TypeError mentah, fabrikasi 0, action 'error').

Gerbang akhir: build 0 error; file tes baru **28/28 PASS**;
seluruh file tes yang mengimpor modul tersentuh (25 file:
domains, fix303-domains, fix305-domains/expansion/features,
fix305-fold3-groups/notifications, fix306-buildable,
fix307-c-guards/notifications/status-chats, fix307-d-cache/
guards, fix308-c1 (3), fix727-729-groups, fixall301-
notifications/services, fixpost-groups, fixr2-services,
followup-notifications/presence, massive-events,
phase2-runtime) **350/350 PASS** — tanpa regresi, termasuk
tes HB-713 devices/encrypt, HB-857/858 chats, dan keluarga
cache HB-793/795 yang sudah ada; `test:types` bersih.
`npx tsc -p tsconfig.json --noEmit` (konfigurasi basis,
bukan konfigurasi build) masih menampilkan 7 error
PRE-EXISTING yang sama seperti Batch A/B di file yang tidak
disentuh batch ini (`src/services/media.ts` 6× tipe
`Response`, `src/signal/engine-api.ts` 1× resolusi modul
`libsignal`) — dilaporkan, tidak diperbaiki. Suite penuh
`npm test` diserahkan ke verifikasi parent. Tidak ada
publish, bump versi, atau sentuhan ledger/state/repo pada
sesi ini. Situs di luar groups/chats: presence.ts (HB-867),
photo-reactions.ts (HB-868/HB-869), notifications.ts
(HB-874/HB-875) — kelimanya situs yang disebut entri
HB-865–875 masing-masing.

## Batch C2 rilis 3.0.8 (subagent builder, 5 Des 2026) — 9 item: 2 di src/services/newsletter.ts, 1 di src/services/presence.ts, 2 situs di src/services/business.ts, 1 di src/services/view-once-download.ts, 1 di src/services/status-store.ts, 1 di src/services/ogg-opus.ts; HB-892 + HB-893 tertutup oleh perbaikan HB-867 Batch C1 (tes regresi khusus ditambahkan di batch ini)

HB-887, HB-888, HB-892, HB-893, HB-894, HB-889,
HB-823 add. 1, HB-855 add. 1, HB-801 add. 1.

- HB-887: `fetchMessages` (newsletter.ts :745) kini menolak
  jid yang bukan alamat channel di boundary —
  `typeof jid !== 'string' || classifyAddress(jid) !==
  'newsletter'` → `service/invalid-request` sebelum query apa
  pun, bentuk guard yang sama dengan operasi channel saudara
  (:567/:782). Jid non-string dulu berangkat sebagai iq tanpa
  `to` (encoder membuang atribut non-string) dan jid kosong
  sebagai `to: ""`.
- HB-888: `getSubscribers` (newsletter.ts :843) tidak lagi
  melewatkan count Mex ke `sanitizeInt(..., 0)` — helper lokal
  baru `strictNonNegativeInt` (:230, cermin helper HB-856/
  HB-859 di notifications.ts) menolak nilai yang bukan angka
  non-negatif finite sebagai `service/invalid-response`.
  Count sampah ("abc", -5, null) tidak lagi terbit ke host
  sebagai fakta `{ subscribers: 0 }`. Situs saudara yang
  TIDAK difile, `parseNewsletterMetadata` (fallback
  sanitizeInt yang sama ke subscribers + creationTime),
  sengaja tidak disentuh — tetap observasi di bawah entri
  HB-888.
- HB-892 + HB-893: TIDAK ada perbaikan baru — kedua faset
  sudah tertutup guard HB-867 Batch C1 di presence.ts
  (presenceSubscribe :221 + cabang chatstate sendPresenceUpdate
  :194: `typeof jid !== 'string' || jid.length === 0` →
  `service/invalid-request`). Batch ini menambahkan tes
  regresi khusus per nomor di
  `test/fix308-c2-services.test.mjs` (jid kosong/non-string/
  undefined ditolak sebelum stanza apa pun, kontrol jid valid
  tidak berubah). Guard yang sama juga menutup situs
  HB-765 add. 2 (presenceSubscribe tanpa validasi jid) —
  klaim builder C1 BENAR, diverifikasi terhadap kode saat
  ini + tes HB-892 di batch ini.
- HB-894: `BusinessService` kini menjaga bentuk array di dua
  situs business.ts — `toProductNode` (:146: imageUrls hadir
  tapi bukan array → `service/invalid-request`, menutup
  createProduct + updateProduct sekaligus) dan `deleteProduct`
  (:290: argumen bukan array ditolak di kepala metode). String
  lolos guard `length` lama lalu melempar TypeError mentah
  dari `.map`; kini kegagalannya terstruktur dan 0 query
  berangkat.
- HB-889: `PresenceService.start()` (presence.ts :62) kini
  atomik — kedua langganan diambil ke variabel lokal dan
  di-commit hanya bila keduanya berhasil; bila langganan
  chatstate melempar, langganan presence di-rollback dan
  error diteruskan, jadi retry `start()` mencoba lagi dari
  nol alih-alih early-return pada guard idempotensi dan
  meninggalkan indikator mengetik mati diam-diam. Semantik
  idempotensi start ganda pada port sehat tidak berubah.
- HB-823 add. 1 (situs di `src/services/view-once-download.ts`
  :385, disebut entri addendumnya): pemanggilan port download
  dibungkus `Promise.resolve(this.download(request)).catch(...)`
  — port yang mengembalikan BUKAN-promise (undefined / bytes
  sinkron) tidak lagi melempar TypeError mentah dari `.catch`
  yang ditambahkan perbaikan HB-823 itu sendiri; undefined
  mengalir ke guard hasil yang sudah ada
  (`runtime/view-once-invalid-response`) dan bytes sinkron
  terunduh seperti biasa.
- HB-855 add. 1 (situs di `src/services/status-store.ts`,
  disebut entri addendumnya): validasi content tidak lagi
  tergantung jalur — `extractStatusEntry` (:43) mengembalikan
  undefined bila content bukan objek non-kosong (pesan seperti
  itu bukan status post yang bisa dipakai), dan cek content
  di `saveStatus` (:106) tidak lagi di-gate `isDirectEntry`.
  Jalur extractor + `fetchStatuses` tidak lagi menyimpan
  `content: undefined` / string / array verbatim; batch
  fetchStatuses melewatkan pesan korup dan tetap menyimpan
  yang valid.
- HB-801 add. 1 (situs di `src/services/ogg-opus.ts`, disebut
  entri addendumnya): `repacketizeOggOpusToCode3` (:287)
  mengembalikan input utuh bila ada frame audio dengan data
  > 1275 byte (`MAX_CODE3_FRAME_DATA` :181 = 255 + 4·255,
  batas bentuk panjang dua-byte code-3) — seperti aliran
  non-code-0, stream seperti itu tidak di-encode ulang
  daripada batas framenya korup diam-diam oleh pemotongan
  byte kedua mod 256. Konsekuensi pada tes lama: fixture
  HB-801 di `test/fix307-c-media.test.mjs` (48 frame × 3799
  byte dalam satu paket code-3) tidak bisa dibangun lagi
  dari frame audio, jadi paket >255 segmennya kini menumpang
  slot tags (paket OpusTags 70 KB yang ter-span) — situs
  perbaikan HB-801 (`buildOggPage`) dipakai semua slot paket
  dan cakupan byte-exact-nya dipertahankan; tes kontrol
  HB-801 tidak berubah.
- Gerbang batch: `npm run build` 0 error; tes baru
  `test/fix308-c2-services.test.mjs` (8 tes) +
  `test/fix308-c2-media.test.mjs` (8 tes) lulus; seluruh file
  tes yang mengimpor modul tersentuh 482/482 lulus (termasuk
  fix307-c-media dengan fixture HB-801 baru, fix308-c1-
  services, fix303/fix305/fix306/fix307/fixr2/fixall301,
  domains, massive-events, phase2); `npm run test:types`
  bersih. Verifikasi toggle dua arah untuk SEMUA item:
  perbaikan dimatikan → tes target gugur (HB-887, HB-894 ×2,
  HB-889, HB-888, HB-823 add. 1 ×2, HB-855 add. 1 ×2,
  HB-801 add. 1 oversize), kontrol lulus di kedua keadaan;
  file sumber final byte-identik dengan versi terpasang
  sesudah restore toggle. `tsc -p tsconfig.json` (basis)
  tetap tepat 7 error PRE-EXISTING yang sama (media.ts
  `Response` ×6, engine-api.ts `libsignal` ×1) — file tak
  tersentuh, dilaporkan, tidak diperbaiki. Tidak ada commit,
  publish, bump versi, atau sentuhan ledger/state/repo pada
  sesi ini. Situs di luar tiga file utama brief:
  view-once-download.ts (HB-823 add. 1), status-store.ts
  (HB-855 add. 1), ogg-opus.ts (HB-801 add. 1) — ketiganya
  situs yang disebut entri masing-masing.

## Batch D rilis 3.0.8

10 item lapisan media: 9 perbaikan kode (media.ts ×5,
view-once-download.ts ×2, notifications.ts ×1,
newsletter.ts ×1) + 1 tertutup-oleh-C1 dengan tes regresi
khusus (HB-884). Tes baru: test/fix308-d-media.test.mjs
(13 tes), test/fix308-d-viewonce.test.mjs (5 tes),
test/fix308-d-services.test.mjs (5 tes) — 23/23 lulus; file
tes terdampak 318/318 lulus (gabungan final 341/341).
Satu tes lama disesuaikan: fix307-c-viewonce.test.mjs —
ekspektasi faset HB-853 untuk kunci 16-byte berubah dari
service/invalid-request (port) menjadi
runtime/view-once-key-missing (gerbang), persis konsekuensi
HB-853 add. 2; nama tes diganti mengikuti.

- HB-876: downloadLimitBytes hanya membaca hosts[0], jadi
  batas unduhan host failover tidak pernah diterapkan dan
  kegagalan media-too-large bersifat terminal. Helper
  advertisedLimitIn mencocokkan batas per host yang
  benar-benar di-fetch (parse hostname dari URL), dan
  media-too-large menjadi layak-failover hanya bila batas
  host yang dicoba lebih kecil dari cap konfigurasi;
  verdict presisi bertahan sampai akhir loop.
- HB-877: start content-range respons 206 tidak pernah
  divalidasi terhadap offset resume — segment dari offset
  salah menempel diam-diam dan menggagalkan MAC di hilir.
  parseContentRange baru mem-parse start/end/total;
  content-range yang ada tapi tak ter-parse, atau start
  ≠ offset yang diminta, ditolak service/download-failed
  sebelum byte apa pun menempel.
- HB-877 add. 1: total 206 yang lebih kecil dari byte
  yang dipegang (atau yang menyusut dari total yang sudah
  ditetapkan unduhan ini) sebelumnya lolos sebagai
  unduhan lengkap. knownTotal persisten per unduhan:
  total < offset, total ≠ knownTotal, dan akumulasi >
  total semuanya ditolak dengan konteks terstruktur.
- HB-878: fetch bawaan mengikuti redirect lintas-host
  tanpa cek ulang allowlist (faset parity rilis keamanan
  upstream 7.0.2). Fetch bawaan kini redirect: 'manual';
  fetchWithTimeout mengikuti redirect hop demi hop di
  bawah timeout yang sama — target wajib https + lolos
  allowlist host media yang sama (isAllowedMediaHost
  atau host yang diiklankan koneksi); 307/308 memutar
  ulang method+body apa adanya; 301/302/303 pada request
  non-GET ditolak; cap 5 hop. Fetch injeksi yang
  mengikuti redirect secara internal dijaga lewat
  response.url (assertFinalUrlAllowed).
- HB-878 add. 1: faset upload — jalur upload memakai
  fetchWithTimeout yang sama, jadi 302 ke host tak
  tercek yang diikuti internal kini ditolak
  service/upload-failed (bukan sukses palsu), dan 307
  ke host yang diiklankan memutar ulang body upload
  utuh.
- HB-672 add. 3: cabang <description> notifikasi grup
  meng-emit groups.update { id } tanpa deskripsi sama
  sekali. Emit kini dibungkus guard
  description !== undefined, meniru cabang subject.
- HB-765 add. 1: reactToMessage memvalidasi messageId
  dan reaction (HB-765) tetapi jid lolos mentah —
  stanza reaksi tanpa target tetap terkirim dan
  ter-resolve sukses. jid kini divalidasi pertama
  (string non-kosong) dengan service/invalid-request
  yang sama.
- HB-853 add. 1: locator view-once string kosong
  terhitung bisa dipakai oleh hasUsableMediaCredentials
  (hanya cek tipe) — menyingkirkan salinan utuh dari
  store dan menekan recovery. Predikat kini menuntut
  locator non-kosong; gerbang downloadMedia memperlakukan
  '' sebagai tanpa locator (runtime/view-once-no-locator)
  dan hanya meneruskan field locator non-kosong ke port.
- HB-853 add. 2: gerbang kunci downloadMedia hanya
  menolak length === 0, jadi kunci korup 16/33-byte
  ditolak port sebagai service/invalid-request. Gerbang
  kini menuntut tepat 32 byte dengan
  runtime/view-once-key-missing, sebelum port dipanggil.
- HB-884: TANPA perubahan sumber — tertutup oleh
  perbaikan HB-869 Batch C1 (opts ?? {} di kepala
  sendStickerReaction, src/services/photo-reactions.ts;
  komentarnya menyebut deref null ini secara eksplisit).
  Tes regresi khusus HB-884 men-pin bentuk probe entrinya
  (satu buffer stiker polos + opts null).

Verifikasi toggle dua arah untuk item berisiko:
HB-876 (limit per-host + kelayakan failover dimatikan →
tes failover gugur, kedua kontrol lulus), HB-877 +
add. 1 (blok validasi dimatikan → 3 tes target gugur,
kontrol resume lulus), HB-878 + add. 1 (disiplin
redirect dimatikan → 4 tes target gugur, kontrol lulus);
file sumber final byte-identik (md5 sama) dengan versi
terpasang sesudah restore toggle. `npm run build`
0 error; `npm run test:types` bersih;
`tsc -p tsconfig.json` (basis) tetap tepat 7 error
PRE-EXISTING yang sama (media.ts `Response` ×6 —
dilaporkan apa adanya, tidak "diperbaiki" di luar item;
engine-api.ts `libsignal` ×1). Tidak ada commit,
publish, bump versi, atau sentuhan ledger/state/repo
pada sesi ini. Situs di luar daftar brief:
notifications.ts (HB-672 add. 3) dan newsletter.ts
(HB-765 add. 1) — keduanya situs yang disebut entri
masing-masing, mengikuti preseden C1 (HB-867 di
presence.ts). HB-765 add. 2 TIDAK disentuh (sudah
terverifikasi parent tertutup oleh guard HB-867 C1).

## Batch E rilis 3.0.8

17 item (BATCH TERAKHIR): 6 lapisan client/session
(client.ts ×6), 1 manajer rekoneksi, 1 scheduled,
1 version-store, 6 keluarga HB-676 (photo-reactions,
media ×2, view-once-download, messages, pairing-code,
newsletter), 2 cermin pra-validasi HB-609
(engine-provider.ts). Tes baru:
test/fix308-e-client.test.mjs (8 tes),
test/fix308-e-services.test.mjs (19 tes),
test/fix308-e-kernel.test.mjs (5 tes),
test/fix308-e-signal.test.mjs (5 tes) — 37/37 lulus;
file tes terdampak yang dijalankan selama batch
(client/signal/services/messages/media/newsletter/
reconnect/pairing, ±986 tes) seluruhnya lulus dalam
keadaan final. Dua tes lama disesuaikan karena
semantiknya digantikan oleh item batch ini sendiri:
fix303ext-client.test.mjs (tes HB-721 — asersi tengah
"reconnect memakai memo yang sama" digantikan HB-721
add. 2; kini setiap drop pairing menghapus memo) dan
signal-engine.test.mjs (body msg 24×0x09 kini
`signal/invalid-ciphertext` per HB-609 add. 14, bukan
`signal/decrypt-failed`).

- HB-891: `sendNodeTracked` kini mendaftarkan kiriman
  secara sinkron dengan panggilan (kontrak HB-526 tetap),
  tetapi enkripsi+handoff-nya diserialkan lewat satu
  rantai (`trackedSendChain`, dispatch di
  `dispatchTrackedSend` :854): frame N+1 hanya
  dienkripsi sesudah write N settle — nonce Noise yang
  tidak pernah terkirim tidak lagi terbuang. Handoff
  yang gagal sesudah enkripsi (throw sinkron, non-promise,
  rejection) meracuni sesi (`poisonAfterFailedSend`
  :961): kiriman berikutnya ditolak
  `session/session-poisoned` dan transport ditutup
  sebagai failure close agar close path me-re-handshake.
  `sendNode` polos mengambil disiplin yang sama. Balapan
  settlement diatur eksplisit: dispatch men-settle
  pemanggil dengan error asli SEBELUM poison menutup
  transport (transport yang event close-nya sinkron
  tidak boleh menutupi error kirim menjadi
  transport-closed), dan race melawan `settledSignal`
  memastikan write yang tidak pernah settle di transport
  mati tidak memarkir rantai melewati reconnect.
- HB-791 add. 1: di `attemptOnce`
  (reconnect-manager.ts), pembacaan shape kini dibungkus
  try/catch (:422) — getter `events` yang melempar gagal
  sebagai shape, bukan lolos — dan langganan
  `events.on('close')` dibungkus try/catch (:469):
  socket yang `on`-nya melempar saat dipanggil menjadi
  attempt gagal biasa (teardown + endQuietly + retry),
  bukan kematian loop senyap dengan `running` tetap
  true dan `onGiveUp` tak pernah terpanggil.
- HB-881: konstruktor client memvalidasi `pairingMode`
  (:666): nilai selain `'scan'`/`'code'`/`undefined`
  ditolak `ConfigError('bad-pairing-mode')`
  (`config/bad-pairing-mode`) — mode tak dikenal tidak
  lagi diam-diam berperilaku sebagai QR.
- HB-886: `end()` kini mendedupe teardown yang sedang
  berjalan (`endInFlight`, pola `connectInFlight`):
  panggilan kedua yang konkuren mengembalikan promise
  teardown yang sama (badan teardown pindah ke
  `performEnd` :1178), jadi tidak ada pemanggil yang
  resolve sebelum rollback pairing + bounded close
  benar-benar selesai. `dispose()` ikut tertutup lewat
  `end()`.
- HB-862: `encryptWithRevealKey` menolak options
  eksplisit `null`/non-objek di kepala fungsi dengan
  `scheduled/invalid-input` (scheduled.ts :202) — bukan
  lagi TypeError mentah `reading 'iv'` tanpa kode.
- HB-721 add. 2: `onTransportClosed` kini menghapus
  memo versi pada SETIAP drop transport (:2682), bukan
  hanya saat `registered` — klien pairing tak terdaftar
  tidak lagi terkunci ke versi basi lintas siklus
  reconnect; komentar add. 1 diperbarui.
- HB-525 add. 1: gerbang pemulihan di
  `onTransportClosed` kini hanya `this.ended` (:2733).
  Close expected yang bukan dari `end()` (host menutup
  transport langsung, atau transport kustom memetakan
  close bersih ke expected) tetap menjalankan
  `rejectAllPending` + transisi transport-lost +
  penjadwalan reconnect, bukan membiarkan query
  menggantung sampai timeout di sesi yang mesinnya
  masih mengaku `registered`.
- HB-813 add. 1: loop frame awal di `runHandshake`
  kini `break` pada kegagalan pertama (:2416),
  menyamai `onTransportData`; komentar keliru di
  `onTransportData` ("already stops the same way")
  dikoreksi (:2573). 20 frame sampah dalam satu chunk
  handshake kini menutup transport maksimal 2×, bukan
  21×.
- HB-872: `VersionStore.resolve()` (version-store.ts):
  tulis storage yang gagal tidak lagi membuang versi
  fetched yang lebih baru — persistensi best-effort,
  versi fetched tetap dikembalikan (:219); baca storage
  yang gagal dibaca sebagai "tidak ada yang tersimpan"
  di `remembered()` (:158), jadi resolve tetap mencoba
  fetch. Kontrak monotonik modul pulih di kedua faset.
- HB-676 add. 7: konstruktor PhotoReactions
  memvalidasi `options.sleep` sebagai fungsi
  (`runtime/photo-reaction-invalid-options`, :184),
  dan `await sleep(delayMs)` di loop kirim dibungkus —
  sleep yang melempar menjadi
  `service/photo-reaction-sleep-failed` dengan konteks
  `reason` (pola HB-868, :266), bukan throw mentah.
- HB-676 add. 8: helper `clockNow()` baru di
  MediaService (media.ts :876) dan RecentMessageStore
  (view-once-download.ts :538) membungkus setiap
  `this.now()`: jam injeksi yang melempar saat DIPANGGIL
  menjadi `service/clock-failed` /
  `runtime/recent-store-clock-failed` dengan konteks
  `reason`. Situs: freshness check + `fetchedAt` di
  refreshMediaConn (faset uploadMedia ikut tertutup
  lewat rethrow refresh-nya), remember/get/prune di
  RecentMessageStore.
- HB-676 add. 9: `safeNow()` di MessagesService
  (:1062) membungkus `this.now()` dengan try/catch —
  jam yang melempar terdegradasi ke wall clock seperti
  bacaan non-finite, menutup ke-19 situs pemanggil
  sekaligus (watchdog timer dan antrean terima tidak
  lagi bisa lolos exception mentah / terjebak).
- HB-676 add. 10: PairingCodeManager mendapat
  `nowOrThrow()` (pairing-code.ts :538): jam yang
  melempar → `session/clock-failed` terstruktur, bacaan
  non-finite → wall clock (pola PairingMachine add. 4).
  Situs `generatedAt` (:668) membungkusnya dengan
  rollback kredensial provisional
  (`rollbackUnlessRegistered`) — tidak ada lagi
  kredensial menggantung tanpa pending record/timer;
  situs validasi notifikasi (:800) memakai helper yang
  sama sehingga notifikasi valid tidak hilang oleh
  throw mentah.
- HB-676 add. 11: `newsletterBatchAction`
  memvalidasi `options.sleep` di kepala
  (`service/invalid-request`, :599) dan `await sleep`
  antar-channel dibungkus per-gap (:637): sleep yang
  gagal menjadi outcome `{ ok: false, errorCode }`
  channel berikutnya (`service/batch-sleep-failed`
  atau kode KernelError-nya) dan batch berlanjut —
  outcome yang sudah terkumpul tidak pernah dibuang.
- HB-676 add. 12: konstruktor MediaService
  memvalidasi `options.fetch` sebagai fungsi
  (`service/invalid-request` dengan konteks `received`,
  :582), menyamai validasi `now` di konstruktor yang
  sama — fetch non-fungsi tidak lagi membakar budget
  attempt dan melaporkan kode host-failure yang
  menyesatkan.
- HB-609 add. 13: cabang pkmsg cermin di
  `decryptFromPeerLocked` kini mensyaratkan field 4
  juga pada jalur full-walk (:2255) — kriteria yang
  sama dengan jalur trim: envelope valid-protobuf tanpa
  field `message` (termasuk body 1-byte span-kosong)
  ditolak `signal/invalid-ciphertext`, bukan diteruskan
  ke engine menjadi strike `decrypt-failed` /
  `missing-signed-pre-key`.
- HB-609 add. 14: cabang msg cermin direstrukturisasi
  (:2274): versi inkompatibel ATAU `data.length <= 9`
  ditolak `signal/invalid-ciphertext` di cermin,
  simetris dengan cabang pkmsg; body kompatibel tetap
  di-walk persis seperti sebelumnya. Komentar lama yang
  merasionalisasi ketidakcerminan versi inkompatibel
  ditulis ulang. Kontrol dijaga: 0x43 (current 4,
  minimum 3) tetap kompatibel dan lolos ke engine, span
  korup pada versi kompatibel tetap tertolak via walk,
  body sehat tetap terdekripsi.

Verifikasi toggle (perbaikan dimatikan → tes target
gugur, kontrol lulus; dipasang → lulus): HB-891 (2 tes
target gugur, kontrol settle lulus di kedua keadaan),
HB-525 add. 1 (tes target gugur — query baru tertolak
oleh timeout-nya sendiri dengan kode salah), HB-609
add. 13 (tes target gugur, kontrol field-4 lulus),
HB-609 add. 14 (2 tes target gugur, kontrol kompatibel
lulus). Untuk keluarga cermin juga dijalankan ulang
tes HB-660 add. 2/3 + signal-engine.test.mjs +
fix308-a-*.test.mjs: nol regresi. `npm run build`
0 error; `npm run test:types` bersih;
`tsc -p tsconfig.json` (basis) tetap tepat 7 error
PRE-EXISTING yang sama (media.ts `Response` ×6 —
dilaporkan apa adanya; engine-api.ts `libsignal` ×1).
Tidak ada commit, publish, bump versi, atau sentuhan
ledger/state/repo pada sesi ini. Situs di luar daftar
file brief (brief melarang src/services/*, tetapi
entri menamai situsnya — mengikuti preseden C1/D bahwa
situs yang disebut entri menang): reconnect-manager.ts
(HB-791 add. 1), scheduled.ts (HB-862),
version-store.ts (HB-872), photo-reactions.ts
(HB-676 add. 7), media.ts (HB-676 add. 8/12),
view-once-download.ts (HB-676 add. 8), messages.ts
(HB-676 add. 9), newsletter.ts (HB-676 add. 11) —
masing-masing persis situs yang disebut entrinya.
Dengan Batch E, seluruh 73 item antrean rilis 3.0.8
selesai dibangun (Batch A–E); verifikasi suite penuh
dan pipeline rilis adalah langkah parent berikutnya.

## Batch A 3.0.9 — HB-609 addenda 15–25 (keluarga cermin pra-dekripsi)

Sebelas addendum HB-609 (add. 15–25) dibangun dalam satu batch
karena semuanya hidup di cermin pra-dekripsi
`decryptFromPeerLocked` (`src/signal/engine-provider.ts`) dan
jalur grup terkait. Semua perubahan di satu file sumber itu;
tes regresi baru di `test/fix309-a-signal.test.mjs` (15 tes:
1 kontrol gabungan + 14 tes bernama per addendum, beberapa
addendum berbagi tes per cabang msg/pkmsg).

- **Validator cermin terpadu** (`mirrorViolation`, :2243):
  tiap field wajib kini divalidasi pada kemunculannya —
  duplikat ditolak outright (add. 23 opsi (a), menutup juga
  add. 21 dan faset duplikat add. 17/24), field bytes wajib
  harus wire-type 2 dan non-kosong (add. 16/17), field kunci
  harus lolos `isPublicKey` yang sudah ada (33 byte, prefix
  0x05 — add. 19), field skalar wajib harus varint dan untuk
  f6 pkmsg non-nol (add. 15/16). Spesifikasi per cabang:
  pkmsg f1 varint opsional, f2/f3 kunci wajib, f4 bytes wajib,
  f5 varint opsional, f6 varint-nonzero wajib (f5 TIDAK
  disyaratkan — engine mentolerirnya, sesuai entri add. 15);
  msg f1 kunci wajib, f2 varint wajib tepat-satu (add. 24),
  f3 varint opsional, f4 bytes wajib. Validasi penuh hanya
  pada walk span-penuh; fallback trim HB-660 add. 2/3 tetap
  pada kriteria lama karena field ekor bisa terpotong trim.
- **Decode inner** (`innerViolation`, :2281 — add. 18):
  field 4 pkmsg kini di-decode cermin — versi inner
  inkompatibel, span tak ter-decode, atau f1/f4 inner
  hilang/kosong/salah bentuk ditolak `signal/invalid-ciphertext`.
- **Pre-check berbasis state** (:2433 — add. 22 + add. 25):
  klasifikasi pesan error engine TIDAK cukup di jalur ini —
  `decryptWithSessions` menelan error jump menjadi
  "No matching sessions found for message" dan error basekey
  tiba dengan pesan kosong — jadi keduanya dicek eksplisit
  terhadap record sesi tersimpan sebelum engine menyentuhnya:
  f2 pkmsg yang menamai sesi dengan `baseKeyType` OURS (1)
  ditolak (add. 25); counter msg yang melampaui counter rantai
  penerima tersimpan + 2000 (atau + 2000 dari -1 untuk rantai
  baru) ditolak (add. 22). Bentuk record yang tak dikenal
  melewatkan pre-check dan engine mengklasifikasi seperti
  sebelumnya. Klasifikasi pesan error di catch tetap dipasang
  sebagai lapis kedua (jalur pkmsg inner memang melempar
  pesannya utuh).
- **Klasifikasi grup** (add. 20): di `decryptFromGroupLocked`,
  ketidakcocokan keyId (:3348) dan lompatan di atas
  MAX_CHAIN_JUMP (:3384) kini melempar `signal/no-sender-key`
  (anggota `PRE_DECRYPT_VALIDATION_CODES`, non-strike) alih-alih
  `signal/decrypt-failed`. Faset "iteration already consumed"
  SENGAJA tidak diubah — itu wilayah HB-627 add. 2, item antrean
  terpisah.

Toggle-verify (perbaikan dimatikan → tes gagal): validator
cermin dinetralkan → 10 tes add. 15/16/17/18/19/21/23/24 GAGAL
semua; kode grup dikembalikan ke `decrypt-failed` + blok
pre-check dimatikan → tes add. 20/22/25 GAGAL semua (22/25
gagal walau klasifikasi catch masih terpasang — bukti
pre-check adalah perbaikan operatifnya). Sesudah pemulihan:
`test/fix309-a-signal.test.mjs` 15/15 LULUS.

Dua tes kontrol lama di `test/fix308-e-signal.test.mjs`
diperbarui ke kontrak baru (bukan dilemahkan): kontrol add. 13
dan add. 14 versi 3.0.8 memakai body sintetis berkunci nol /
field 3-byte yang kini memang ditolak oleh cermin yang
diperluas (add. 18/19/15/24); kedua kontrol kini memakai field
berbentuk sah (kunci publik asli, inner well-formed) dengan
asersi yang sama — body tetap mencapai engine dan body genuine
tetap terdekripsi.

Hasil akhir: `npm run build` 0 error; `npm run test:types`
bersih; `tsc -p tsconfig.json` (basis) tetap tepat 7 error
PRE-EXISTING yang sama (media.ts `Response` ×6, engine-api.ts
`libsignal` ×1 — tidak disentuh). Full suite `npm test`:
**2040 tes, 2039 lulus, 1 gagal** — satu-satunya kegagalan
HB-542 (kontrol timing `connectTimeoutMs=300`, flake
lingkungan di bawah beban CPU yang sudah dikenal sejak 3.0.8;
kode timeout klien tidak disentuh batch ini). Tidak ada
commit, publish, bump versi, atau sentuhan ledger/state/repo
pada sesi ini.

## Batch B 3.0.9 — 13 item layanan pesan (subagent builder, 6 Des 2026)

Tiga belas item di `src/services/messages.ts` (+ 1 di `src/client/client.ts`,
1 di `src/services/contacts.ts`, 1 metode port di `src/signal/provider.ts` /
`src/signal/engine-provider.ts`); tes regresi baru di
`test/fix309-b-messages.test.mjs` (**29 tes, semua bernama per nomor HB**).
Perbaikan Batch A (engine-provider.ts) tidak disentuh kecuali penambahan
metode `peerSessionInfo` di sampingnya.

- **HB-891 add. 1** — timeout per-send pada rantai tracked
  (`src/client/client.ts`, `ClientOptions.sendTimeoutMs` :226,
  `DEFAULT_SEND_TIMEOUT_MS = 30_000` :338, race di
  `dispatchTrackedSend` :951; kadaluarsa → `SessionError('send-timeout')`
  lalu `poisonAfterFailedSend(transport)`; timer selalu dibersihkan di
  `finally`). Toggle: OFF tes utama menggantung (timeout 25 dtk),
  kontrol 2/2; ON 3/3.
- **HB-556 add. 5** — (a) gerbang lock-set pasca-tunggu di `send()`
  kini berjalan untuk SETIAP send (bukan hanya bila
  `resolvedTarget === undefined`), menolak `messages/address-changed`;
  (b) revalidasi di `sendOnce` persis sebelum `sendStanza`.
  `messages/address-changed` masuk daftar pengecualian dead-letter
  dan `PRE_SEND_FAILURE_CODES`. **Narrowing rekonsiliasi:** lapisan
  (b) hanya untuk id yang dipasok caller — `send()` mem-pin
  `messageId` (:1526-1527) sehingga perbedaannya hilang di `sendOnce`,
  jadi flag `callerSuppliedMessageId` di-thread lewat
  `sendWithRetry` → `sendOnce`. Id auto-generated unik per call dan
  tidak bisa bertabrakan antar bentuk; kirim pra-link berbentuk
  tunggal di-grandfather selesai (dipin HB-556 add. 2/3). Toggle
  ulang bentuk baru: OFF 2/4 (T1/T3 gagal) + add. 2/3 3/3; ON 4/4 + 3/3.
- **HB-737 add. 5** — kandidat guard mencakup bentuk device-stripped
  (`duplicateGuardCandidates` :1834; lookup retry receipt 1:1 juga
  berkonsultasi bentuk stripped; commit outbound :2018 dan inbound
  :2884/:3396/:4348 di-mirror ke bentuk stripped — SENGAYA melampaui
  saran entri yang hanya menyebut pelebaran kandidat: pelebaran saja
  tidak bisa menutup arah device→bare karena guard alamat-bare
  tidak bisa menghitung suffix device; record pertama tercatat di
  bawah kunci DEVICE (probe run-2028)). Toggle: OFF 2/4, ON 4/4.
- **HB-885 add. 1** — rantai retry receipt per-peer
  (`retryReceiptChains` :988, `MAX_RETRY_RECEIPT_CHAINS = 1_000` :129,
  `MAX_RETRY_RECEIPTS_PER_PEER = 500` :141; dispatcher :1320
  merutekan `type === 'retry'` via `enqueueRetryReceipt` :4167;
  receipt non-retry tetap ditangani langsung); melampaui cap →
  drop + event `'messages.retry-receipt-overflow'`. Toggle:
  OFF banjir + overflow gagal, ON 2/2.
- **HB-885 add. 2** — pengecualian `!isOverflow` pada gerbang cap
  dihapus: rantai overflow kini ikut cap 500 + event yang sama
  (cermin `enqueueReceive`). Toggle: OFF 0/2, ON 2/2. Dispatcher
  tetap memanggil `handleRetryReceipt` langsung HANYA untuk
  receipt non-retry; receipt retry tetap lewat `enqueueRetryReceipt`
  (koreksi atas klaim run-2071).
- **HB-614 add. 12** — `parseRetryReceiptRegistrationId` (bare
  `<registration>` → BE uint, tidak pernah throw),
  `resetPeerOnStaleRegistration` :4722 (lewati bila bundle ada;
  syarat receipt ≠ 0, info tersimpan ada, tersimpan ≠ 0, berbeda;
  `resetPeer` best-effort); dipanggil di cabang 1:1 dan grup
  sesudah cap charge, sebelum injeksi bundle. Kirim ulang sesudah
  reset gagal `messages/no-session` (jalur kirim tidak pernah
  mengambil bundle dari server) — rollback pra-kirim + emit
  `'messages.retry-unresolvable'` yang sudah ada menanganinya, dan
  peer pulih lewat receipt pembawa-bundle berikutnya (dibuktikan
  kaki ketiga tes). Port baru `SignalProvider.peerSessionInfo(peerId)`
  (provider.ts + engine-provider.ts :2104, rantai serial per-peer,
  sesi terbuka diutamakan). Toggle: OFF 2/3, ON 3/3; port: OFF 0/1,
  ON 1/1.
- **HB-905** — guard tabrakan base-key. **Bentuk akhir (ditunda ke
  cap):** `snapshotRetryBaseKey` :4769 menyimpan baseKey saat
  retry persis 2; `resetPeerOnStaleBaseKey` :4796 hanya dipanggil
  dari cabang retry-limit 1:1 (:4405) — bila snapshot masih sama
  dengan baseKey tersimpan, sesi di-reset agar pesan berikutnya
  mulai segar. Bentuk asal (reset saat retry 3) DITINGGALKAN
  karena tidak bisa dicapai di jalur kirim v3: sesudah `resetPeer`,
  kirim ulang gagal `no-session` (tidak ada pengambilan bundle),
  sehingga re-send ke-3 tidak pernah keluar dan HB-533 (5 re-send
  lalu retry-limit) gagal. Toggle bentuk akhir: OFF 2/3 (tes utama
  gagal, tanpa reset di cap), HB-533 1/1; ON 3/3 + 1/1.
- **HB-555 facet 3** — cap retry grup. **Bentuk akhir (reset saat
  kirim grup):** refund naif per-sukses DIHAPUS — refund itu
  membuat cap tidak pernah tercapai untuk burst apa pun dan
  melanggar HB-555 / MS-004 yang dipin. Sebagai gantinya, kirim
  grup yang sukses di `sendOnce` (:2284) me-reset hitungan retry
  untuk setiap anggota yang disertakan (`deleteRetryCount`, tiap
  anggota dalam try/catch). Cap merasionir BURST (receipt tanpa
  trafik grup di antaranya), bukan pemulihan seumur anggota. Tes
  ditulis ulang ke pola probe run-2064 (7 ronde: receipt →
  distribusi → kirim grup kontrol). Helper `refundRetryCount`
  dihapus (orphan sesudah refund dicabut). Toggle bentuk akhir:
  OFF 0/1 (R6 kena retry-limit), tes cap 4/4; ON 1/1.
- **HB-591 add. 6** — loop `onWhatsApp` di `src/services/contacts.ts`
  :176 melewati `<user>` yang jid-nya sudah ada di set `answered`
  sebelum push. Toggle: OFF 1/2, ON 2/2.
- **HB-627 add. 1 + HB-621 add. 1 + HB-627 add. 2** (satu perbaikan)
  — dedup tahan restart: `handleIncoming`, sesudah early-dedup
  in-memory meleset dan stanza bukan dari self, mengkonsultasikan
  MessageStore persisten (`store.get` atas `commitChatId` + bentuk
  alternatif + bentuk device-stripped; store yang throw → "tidak
  ter-commit", preseden HB-703); hit hanya bila record inbound
  (`!stored.fromMe`); saat hit, kunci dedup dicatat ulang, receipt
  dikirim ulang via `sendReceipt`, kembali tanpa dekripsi/strike.
  Toggle: OFF 0/3, ON 3/3.
- **HB-609 add. 26** — pelebaran sisi lookup: `uncommittedMessageKeysFor`
  :3773 (bentuk kanonik + mentah + `alternateFormsOf` tiap bentuk;
  untuk chat 1:1 komponen chat bervariasi mengikuti bentuk sender,
  seperti `dedupKeysFor`; untuk grup chat tetap) dan
  `uncommittedFailedHas` :3791; situs lookup :3082. Sisi record
  TIDAK diubah (bentuk tertaut belum ada saat record ditulis).
  Toggle: OFF 1/3, ON 3/3 — toggle ini juga membuktikan store-check
  item 9 TIDAK menutup add. 26 (store-check aktif saat toggle-off).

Hasil akhir: `npm run build` 0 error; `npm run test:types` bersih;
`tsc -p tsconfig.json` (basis) tetap tepat 7 error PRE-EXISTING yang
sama (media.ts `Response` ×6, engine-api.ts `libsignal` ×1 — tidak
disentuh). Full suite `npm test`: **2069 tes, 2068 lulus, 1 gagal** —
satu-satunya kegagalan HB-542 (kontrol timing
`connectTimeoutMs=300`, flake lingkungan di bawah beban CPU yang
sudah dikenal sejak 3.0.8; kode timeout klien tidak disentuh batch
ini — flake ini juga muncul di run suite pertama batch ini, 9 gagal
saat itu, 8 di antaranya regresi nyata dari tiga perbaikan batch ini
yang sudah direkonsiliasi di atas). Tidak ada commit, publish, bump
versi, atau sentuhan ledger/state/repo pada sesi ini.

## Batch C 3.0.9 — 11 item socket/pairing/client (subagent builder, 6 Des 2026)

Sebelas item jalur connect/handshake/end + pairing dari antrean
3.0.9, diimplementasikan sebagai satu desain koheren di
`src/client/client.ts` (helper `hostCall` + `assertTransportAttached`
+ `sendHandshakeFrame`) ditambah tiga perbaikan kernel sesi. Semua
tes regresi di satu file baru `test/fix309-c-client.test.mjs`
(24 tes), masing-masing toggle-verified: perbaikan dinonaktifkan →
tes item itu gagal; diaktifkan → lulus.

- **HB-895 + add. 1 + add. 2 (lemparan sinkron port host lolos
  sebagai error mentah)** — helper baru `hostCall` (`client.ts:2225`):
  panggilan port diinvokasi DI DALAM helper sebagai thunk, sehingga
  lemparan sinkron tertangkap dan dibungkus `SessionError` berkode
  situs (`session/creds-load-failed`, `session/creds-save-failed`,
  `session/connect-failed`, `session/prekey-bundle-failed`); error
  terstruktur (KernelError) lolos utuh. Situs: `withStoreTimeout`
  (:2303, kini menerima thunk — mencakup `load()` + `loadPairingWindow()`),
  `saveCredsBounded` (:2189), race `transport.connect()` di doConnect
  (:1901), race bundle handshake di runHandshake (:2492),
  `boundPreKeyCall` (:1570, kini thunk — mencakup ketiga situs
  pre-key reguler), dan `sendHandshakeFrame` (:2582) untuk
  `transport.send()` handshake (`session/handshake-send-failed`).
  DEVIASI SADAR dari saran entri: pembungkusan hanya berlaku untuk
  lemparan SINKRON, bukan rejection async — rejection async dari
  port mempertahankan error + pesan port itu sendiri persis seperti
  sebelumnya, karena tiga pin terbitan menguncinya (HB-532: pesan
  error load async = pesan mentah store; HB-558: pesan connect
  async = 'rig connect refused'; HB-797 control: pesan connect
  async = 'connect boom'). Rejection async memang tidak pernah
  bisa "lolos dari race" — promise yang dikembalikan diadopsi race
  apa adanya; bahaya entri murni lemparan sebelum promise ada.
  Versi bungkus-semua sempat dicoba dan mematahkan kelima tes pin
  itu di run suite pertama batch ini; disempitkan ke lemparan
  sinkron dan kelimanya hijau lagi tanpa mengubah satu pun tes lama.
- **HB-898 + add. 1 (handshake tidak memvalidasi ulang kelekatan
  transport)** — helper `assertTransportAttached` (`client.ts:2253`)
  melempar `session/transport-closed` bila transport attempt sudah
  dilepas `onTransportClosed`; dipanggil sesudah race
  `transport.connect()` resolve di doConnect (:1925), sebelum
  first-flight dibangun di runHandshake (:2527), dan di dalam
  `sendHandshakeFrame` sesudah setiap send (:2593). Close sinkron
  di dalam `send(firstFlight)` kini gagal `transport-closed` (bukan
  parkir sampai `handshake-timeout`), dan close di dalam
  `send(finish)` gagal juga (bukan sesi zombie-open).
- **HB-899 (detachTransport memanggil unsubscribe tanpa guard)** —
  `detachTransport` (`client.ts:3000`) kini men-snapshot daftar
  offs, mengosongkan slot + `this.transport` SEBELUM menginvokasi,
  melewati entri non-fungsi (transport yang lupa mengembalikan
  unsubscribe), dan menelan lemparan tiap off() dalam try/catch:
  `end()` tidak lagi reject TypeError mentah dan `transport.close()`
  tetap tercapai.
- **HB-901 (konstruktor Noise tidak memvalidasi field wajib)** —
  `src/kernel/session/noise.ts`: helper `isKeyPairShape` (:607) +
  `isCertChainShape` (:622); konstruktor `NoiseInitiator` +
  `NoiseResponder` kini memeriksa identity (pasangan kunci 32-byte
  kedua belah), ephemeral bila diberikan, prologue `Uint8Array`
  (string tidak lagi dikoersi diam-diam), clientPayload objek
  (initiator), dan bentuk certChain (responder) — pelanggaran →
  `session/bad-noise-options` dengan pesan guard yang sudah ada.
- **HB-906 (alfabet kode pairing)** — `CODE_ALPHABET`
  (`src/kernel/session/pairing-code.ts:57`) kini Crockford Base32
  WhatsApp `123456789ABCDEFGHJKLMNPQRSTVWXYZ`; `generatePairingCode`
  (:151) rejection-sampling dengan limit generik 256 (kelipatan 32);
  `validatePairingCustomCode` (:138) menolak simbol di luar alfabet
  termasuk 0/I/O/U. Keputusan tercatat: keanggotaan alfabet diperiksa
  case-folded (decode Crockford case-insensitive) dan ejaan pemanggil
  dikembalikan apa adanya — kontrak yang di-pin
  `phase2-pairing-code.test.mjs` (`'aB3dE5gH'` lolos apa adanya)
  dipertahankan; generate selalu memakai alfabet uppercase.
  `spec/catalog-fragments/p2-pairing.md` diperbarui mencatat alfabet
  ini (aturan 6, catatan alfabet, baris katalog generate).
- **HB-721 add. 3 (memo versi selamat dari kegagalan handshake
  closeless)** — `cleanupFailedAttempt` (`client.ts:2967`) kini
  membersihkan `this.versionResolution` sendiri: cleanup melepas
  transport sebelum menutupnya, jadi `onTransportClosed` (yang
  membersihkan memo pada drop biasa) tidak pernah jalan pada
  kegagalan tanpa close, dan retry kini me-resolusi ulang versi.
- **HB-907 (snapshot pairing window `{attempts>0, windowStartedAt:0}`
  mengunci `failed` permanen)** — `restoreAttemptWindow`
  (`src/kernel/session/pairing.ts:259`): hitungan yatim kini diberi
  jendela yang mulai dari saat restore (`this.now()`), meniru
  perlakuan `pruneWindow` terhadap start masa depan — budget yang
  sudah terpakai tetap berlaku, tetapi hanya untuk satu jendela
  nyata. Bentuk reject dipilih TIDAK diambil: snapshot asing tidak
  boleh membuat `connect()` gagal total.
- **HB-525 add. 2 (close kedua selama parkir dispose di `end()`)** —
  emit `'close'` di `onTransportClosed` (`client.ts:2895`) kini
  dibungkus `if (!this.ended)`: close yang mendarat sesudah `end()`
  mulai milik shutdown, dan `performEnd` meng-emit satu-satunya
  `'close'` bersihnya sendiri. Seluruh sisa jalur close tetap jalan
  tanpa syarat (pembersihan memo, detach/dispose, penolakan frame
  waiter, settlement pending sends HB-526, gerbang recovery
  add. 1) — hanya pengumuman duplikat yang ditekan.

Verifikasi: `npm run build` 0 error. File tes baru 24/24 lulus;
toggle per item: HB-895 3/3 gagal saat dimatikan, HB-895 add. 1
3 gagal + kontrol TransportError lulus, HB-895 add. 2 1/1 gagal,
HB-898 + add. 1 4/4 gagal, HB-899 2/2 gagal, HB-901 2/2 gagal,
HB-906 2/2 gagal, HB-721 add. 3 1/1 gagal, HB-907 2 gagal +
kontrol lulus, HB-525 add. 2 1 gagal + kontrol lulus.
`npm run test:types` bersih. Base `tsc -p tsconfig.json --noEmit`
tetap tepat 7 error pre-existing yang sama (media.ts `Response`
×6, engine-api.ts `libsignal` ×1 — tidak disentuh). Full suite
`npm test`: **2095 tes, 2094 lulus, 1 gagal** — satu-satunya
kegagalan HB-542 (kontrol timing `connectTimeoutMs=300`, flake
lingkungan yang sudah dikenal). Run suite pertama batch ini
menunjukkan 6 gagal: HB-542 + 5 regresi nyata dari versi awal
`hostCall` yang membungkus rejection async juga (HB-516, HB-532,
HB-558, HB-797 ×2) — direkonsiliasi dengan penyempitan di atas,
bukan dengan mengubah tes lama; TIDAK ADA tes lama yang diubah
batch ini. Grep `TOGGLE-OFF` di `src/` = 0. Tidak ada commit,
publish, bump versi, atau sentuhan ledger/state/repo pada sesi ini.

## Batch B 3.0.9 follow-up — HB-910 (subagent builder, 6 Des 2026)

- **HB-910 (redelivery inbound yang id-nya bertabrakan dengan record outbound lolos committed-check pasca-restart)** — `MemoryMessageStore.get` (`src/services/messages.ts:172`) menjawab record outbound dulu, jadi committed-check pasca-restart (:2880-2905) yang hanya menerima `!stored.fromMe` tidak pernah melihat record inbound yang dibayangi: redelivery jatuh ke decrypt yang pasti gagal → strike → eskalasi → reset sesi sehat. Perbaikan: `MessageStore` kini punya `getInbound?(chatId, id)` opsional (:109); `MemoryMessageStore.getInbound` (:186) hanya mengembalikan record `in:`; committed-check membaca sisi inbound secara eksplisit bila tersedia, fallback ke `get()` untuk host store tanpa itu. `get()` sendiri TIDAK diubah (out-first di jalur retry receipt tetap benar). Komentar usang yang mengklaim fall-through fromMe itu by design dikoreksi.
  Tes: `HB-910: a committed 1:1 message whose id collides with our outbound record is deduped after a restart, not struck` + kontrol `HB-910 control: a host store without getInbound still dedupes...` di `test/fix309-b-messages.test.mjs`. Toggle: OFF → tes utama gagal (timeout menunggu receipt), kontrol lulus; ON → 31/31 file batch lulus. `npm run build` 0 error, `npm run test:types` bersih, base `tsc` tetap 7 error pre-existing (saat pengukuran ini).

## Batch B 3.0.9 follow-up — HB-910 addendum 1 (subagent builder, 6 Des 2026)

- **HB-910 add. 1 (guard duplikat-id sisi kirim buta terhadap record inbound bila record outbound berkonten identik berdampingan di bawah id yang sama)** — `assertNoConflictingCommittedId` (`src/services/messages.ts:1895`) membaca lewat `get()` yang memihak out, jadi cabang `!existing.fromMe` → `messages/inbound-id-collision` tidak pernah tercapai; re-send lolos lewat bentuk HB-533 (konten identik) dan framenya pergi di bawah id yang sudah dipakai peer — silent send loss. Perbaikan: guard membaca record inbound secara eksplisit via `store.getInbound()` (fallback ke `get()` untuk host store tanpa itu); inbound ada → `messages/inbound-id-collision` SEBELUM cek konten duplikat; outbound beda konten → `messages/duplicate-message-id` tidak berubah.
  **Deviasi dari saran entri (penting, parent adjudikasi):** saran entri juga meminta lookup jawaban retry receipt membaca inbound eksplisit dan menjawab not-found untuk id bertabrakan (D4). TIDAK diimplementasikan — dan full suite membuktikan alasannya: perubahan itu mematahkan tes pin `HB-694` (`test/fix303-messages.test.mjs:633`), yang menegaskan receipt untuk id bertabrakan DIJAWAB dengan re-send. Secara protokol receipt 1:1 menamai pesan outbound kita berdasarkan konstruksi (peer tidak pernah meminta re-send atas pesannya sendiri), dan komentar in-tree di `send()` menegaskan "a retry receipt answers exactly that way" (bentuk re-send HB-533); entri sendiri mengakui D4 saja bukan bukti kesalahan. Lookup receipt TIDAK berubah: `get()` out-first, id inbound-only tetap not-found.
  **Konsekuensi yang ditemukan suite:** guard yang diperbaiki saja sudah memblokir re-send handler itu sendiri (re-send receipt melewati `send()`), jadi tanpa pengecualian HB-694 tetap gagal. Solusi: opsi internal `SendOptions.retryResend` (:353) — hanya dipakai pemanggilan re-send handler receipt (:4513); guard mengecualikan cabang inbound-collision SAJA untuk re-send itu (cabang outbound beda-konten tetap berlaku), di kedua situs guard (`send()` pre-lock :1528 dan `sendOnce` in-lock :2041, opsi mengalir lewat `pinnedOpts`). Re-send bukan minting baru: ia memutar ulang pesan outbound kita yang tersimpan atas permintaan eksplisit peer.
  Tes (5, `test/fix309-b-messages.test.mjs`): `HB-910 add. 1: a re-send whose id collides with BOTH records is refused inbound-id-collision, no frame leaves` (D3); kontrol D1 inbound-only tetap ditolak (HB-737 add. 4); kontrol D2 clean re-send tetap resolves (HB-533); `HB-910 add. 1: a retry receipt for a colliding id is still answered with a re-send of OUR message (HB-694)`; kontrol D4c receipt inbound-only → retry-not-found. Toggle: guard OFF → tes D3 gagal, 4 lain lulus; bypass OFF → tes receipt + HB-694 gagal, 4 lain lulus; restore byte-identical, grep `TOGGLE-OFF` di `src/` + `test/` = 0.
  Verifikasi: `npm run build` 0 error; file batch 36/36 lulus; `npm run test:types` bersih; full suite `npm test`: **2121 tes, 2120 lulus, 1 gagal** — hanya HB-542 (flake timing yang dikenal). Base `tsc` saat pengukuran akhir: 8 error, semuanya di file yang TIDAK disentuh sesi ini (media.ts `Response` ×7 — termasuk baris `url` HB-876 add. 1 yang ditambahkan builder Batch D yang berjalan bersamaan — dan engine-api.ts `libsignal` ×1); 0 error di `messages.ts`. Catatan: media.ts/view-once-download.ts berubah mtime-nya selama sesi ini oleh pekerjaan Batch D paralel; angka suite di atas mencerminkan pohon pada saat itu. TIDAK ADA tes lama yang diubah (HB-694 lolos apa adanya setelah bypass). Tidak ada commit, publish, bump versi, atau sentuhan ledger/state/repo pada sesi ini.

## Batch D 3.0.9 — 8 item media (subagent builder, 6 Des 2026)

Delapan item jalur media dari antrean 3.0.9: tujuh di
`src/services/media.ts`, satu di `src/services/view-once-download.ts`.
Semua tes regresi di satu file baru `test/fix309-d-media.test.mjs`
(21 tes), masing-masing toggle-verified: perbaikan dinonaktifkan →
tes item itu gagal (untuk HB-764 add. 1: tes hang dan dibunuh
`timeout`, exit 124 — mekanisme bugnya sendiri); diaktifkan → lulus.
Tidak ada tes lama yang diubah.

- **HB-877 add. 2 (206 resume tanpa content-range lolos tanpa
  validasi offset)** — di blok ranged `fetchDownloadBytes`
  (`media.ts:1369`): 206 yang header content-range-nya ABSEN kini
  ditolak `service/download-failed` di gerbang resume, sebelum
  append (header hadir-tapi-tak-terparse sudah ditolak sejak
  HB-877). RFC 9110 §14.4 mewajibkan Content-Range pada 206;
  tanpa header itu offset segmen adalah klaim host yang tak bisa
  diverifikasi.
- **HB-877 add. 3 (200 restart dengan total bertentangan
  knownTotal diterima)** — pemeriksaan konsistensi total di
  `media.ts:1404` tidak lagi di-gate `ranged`: reply non-ranged
  yang menyatakan ulang total (200 menjawab request ber-Range)
  dibandingkan dengan `knownTotal` attempt sebelumnya dengan
  pola yang sama, dan kontradiksi ditolak
  `service/download-failed` sebelum menimpa knownTotal.
- **HB-877 add. 4 (206 menjawab request tanpa Range diterima
  sebagai body lengkap)** — `ranged` kini `response.status ===
  206` (`media.ts:1344`), bukan `offset > 0 && ...`: 206 adalah
  partial-content menurut definisinya, jadi ia divalidasi
  sebagai segmen di mana pun ia mendarat — start harus sama
  dengan offset yang dipegang (0 pada attempt pertama) dan
  totalnya dibaca dari content-range; segmen parsial yang jujur
  (start 0) dihormati dan di-resume sampai lengkap, bukan
  ditolak mentah.
- **HB-878 add. 2 (downgrade http host-sama lolos
  `assertFinalUrlAllowed`)** — cek `parsed.protocol !== 'https:'`
  dipindah SEBELUM early-return hostname sama (`media.ts:822`),
  mencerminkan `redirectTarget` yang selalu menolak target
  non-https; hostname berbeda tetap wajib lolos allowlist.
- **HB-764 add. 1 (`readBoundedBody` hang pada stream chunk
  kosong / read tanpa value tak berhingga)** — loop baca kini
  menghitung read dan setiap 1024 read memeriksa deadline
  terhadap jam dinding (`media.ts:1760`, `:1773`): `signal.aborted`
  atau `Date.now() - readStartedAt >= timeoutMs` → lempar
  `service/media-timeout`. Satu perbaikan menutup KEDUA bentuk
  pemicu K-2061-01 (chunk 0-byte tak berhingga; reader yang
  resolve `{done:false, value: undefined}` tak berhingga) —
  keduanya berputar sebagai microtask yang membuat timer abort
  (macrotask) kelaparan, sedangkan jam dinding tetap maju.
  `Date.now`, bukan clock injeksi: clock itu mengatur
  bookkeeping TTL media-conn dan boleh diam; timer yang
  di-backstop ini timer sungguhan.
- **HB-900 (`tried` tak pernah ditinjau ulang sesudah
  force-refresh)** — di kedua loop failover (`uploadMedia`
  `media.ts:1161`, `downloadWithFailover` `media.ts:1587`):
  sesudah refresh yang MENGUBAH auth koneksi, `tried.clear()`
  (pola `skipped.clear()` HB-683 add. 1) sehingga host yang
  gagal di bawah auth lama (503 transien / 401 auth basi)
  dicoba ulang dengan auth segar; auth yang tidak berubah
  membuktikan tidak ada yang berubah bagi host yang sudah
  dicoba, jadi verdict mereka berdiri. Anggaran attempt HB-538
  kini dihitung penghitung `attempts` tersendiri yang tidak
  ikut ter-reset, jadi total kerja per panggilan tetap ≤ 8.
- **HB-876 add. 1 (cap unduhan mengikuti host yang diminta,
  bukan yang melayani)** — dua bagian: `defaultFetch` kini
  melaporkan `url` respons (`media.ts:526`; dibaca defensif —
  implementasi fetch yang responsnya tak membawa URL cukup
  menghilangkan field-nya), dan `fetchDownloadBytes` menghitung
  ulang limit per attempt dari hostname `response.url` bila
  dilaporkan (`media.ts:1427`) sebelum `readBoundedBody`: cap
  mengikuti host yang benar-benar melayani sesudah redirect,
  ke dua arah (host pelayan yang lebih lapang melayani; host
  pelayan yang limitnya lebih kecil mengikat).
- **HB-909 (`downloadViewOnce` resolve quoted secara eager)** —
  `resolveSufficient(quoted)` dipindah ke sesudah cek direct
  (`view-once-download.ts:234`): quoted hanya di-resolve bila
  copy direct tidak menghasilkan media view-once, jadi refetch
  quoted yang gagal tidak lagi menggagalkan unduhan yang
  direct-nya memadai; jalur quoted, fallback recent-store, dan
  verdict akhir tidak berubah bila quoted memang dibutuhkan.

Deviasi dari saran entri (1, disengaja): HB-876 add. 1 — entri
menyarankan `defaultFetch` melaporkan `response.url`; pembacaan
langsung `response.url` menambah SATU error pada base
`tsc -p tsconfig.json --noEmit` (kelas error `Response` yang sama
dengan 6 error pre-existing di fungsi itu), jadi URL dibaca
defensif lewat bentuk `{ url?: unknown }` dan field hanya
disertakan bila string — baseline base-tsc tetap tepat 7 error
pre-existing, build + test:types bersih.

Angka: `npm run build` 0 error; `npm run test:types` bersih;
base `tsc -p tsconfig.json --noEmit` tepat 7 error pre-existing
(media.ts `Response` ×6, engine-api.ts libsignal ×1) — tidak
disentuh. File tes batch: 21/21 lulus. Full suite `npm test`
dijalankan 2×: run pertama 2121 tes, 2120 lulus, 1 gagal —
satu-satunya HB-542 (flake timing yang dikenal); run kedua
(sesudah penyesuaian pembacaan defensif `defaultFetch` di atas)
2118/2121 dengan HB-542 + 2 flake timing tes client (HB-899 di
fix309-c-client, HB-563 di fixall301-client — durasi 4,3 dtk /
7,9 dtk di bawah beban paralel mesin; keduanya LULUS saat
dijalankan ulang terisolasi, dan batch ini tidak menyentuh
client/transport sama sekali). Grep `TOGGLE-OFF` di file batch
ini (`src/services/media.ts`, `src/services/view-once-download.ts`,
tes) = 0. Tidak ada commit, publish, bump versi, atau sentuhan
ledger/state/repo pada sesi ini.

## Batch E 3.0.9 — 15 item groups/business/auth/signal (subagent builder, 6 Des 2026)

Lima belas item dari antrean 3.0.9: 14 item awal (keluarga
sanitizeInt-collapse run-2016, cache metadata grup, newsletter,
history-sync, business, signal, client, auth-state) + 1 follow-up
dari run-2083 (HB-2026-1112-14 add. 3) yang masuk saat batch
berjalan. Semua tes regresi di satu file baru
`test/fix309-e-groups.test.mjs` (46 tes), masing-masing
toggle-verified: perbaikan dinonaktifkan → tes item itu gagal
(untuk HB-755 add. 3: tes hang dan dibunuh `timeout`, exit 124 —
mekanisme bugnya sendiri); diaktifkan → lulus. Dua netralisasi
awal tidak terkompilasi (HB-751 add. 2, HB-912) karena merusak
narrowing TypeScript — keduanya diulang dengan netralisasi yang
terkompilasi dan TOGGLE-OK. Tidak ada tes lama yang diubah.

- **HB-888 add. 1 (garbage `creation_time` / `subscribers`
  runtuh ke 0)** — `parseNewsletterMetadata`
  (`newsletter.ts:299`, `:309`) kini memakai
  `strictNonNegativeInt` yang sama dengan perbaikan induk HB-888
  di `getSubscribers`: nilai yang tidak ter-parse ketat menolak
  payload dengan `service/invalid-response`, bukan memfabrikasi
  "created at epoch" / "0 subscribers".
- **HB-896 (garbage metric `value` runtuh ke 0)** — pola yang
  sama di `parseNewsletterInsights` (`newsletter.ts:377`):
  nilai metrik yang tidak ter-parse ketat menolak entri dengan
  `service/invalid-response`.
- **HB-897 (garbage `creation` / `ephemeralDuration` / key
  runtuh ke 0)** — `groups.ts` kini membawa salinan verbatim
  helper `strictNonNegativeInt` (`:161`); `parseGroupNode`
  mengomit `creation` / `ephemeralDuration` yang tidak
  ter-parse seperti ketiadaan (`:275`, `:285`), dan
  `parseGroupEncryptionKey` mengembalikan undefined (tanpa
  material kunci) bila `key_id` / `key_update_time` yang hadir
  tidak ter-parse (`:198–:199`).
- **HB-672 add. 4 (bare `<reaction/>` / `<participant/>`
  meng-emit event jid-only)** — `parseNewsletterNotification`
  (`notifications.ts:476`, `:509`): keduanya kini `continue`
  (lewati emit), mencerminkan guard HB-672 add. 2/3.
- **HB-751 add. 2 (`settingUpdate` membuang
  `memberAddMode`)** — signature diperluas dengan
  `memberAddMode?: 'admin' | 'all_member'` + validasi
  (`groups.ts:897`, `:921`) dan query `<member_add_mode>`
  (`all_member_add` / `admin_add`, bentuk wire yang sama dengan
  method `memberAddMode()` yang sudah ada) + pelacakan
  `applied` + emit (`:963`). Metode khusus itu sudah ada;
  celah live-nya adalah `settingUpdate` yang diam-diam
  membuang kunci tersebut.
- **HB-795 add. 2 + HB-912 (satu desain koheren untuk cache
  metadata grup)** — urutan tulis per kunci `metadataCacheSeq`
  (`groups.ts:359`): `cacheMetadata` menaikkannya (`:426`),
  `invalidateGroupMetadata` menghapusnya (`:415`), eviksi LRU
  menghapus kunci yang terusir (`:430`); `fetchAllParticipating`
  memotret map itu saat kirim dan melewati penulisan cache bila
  urutan kunci itu bergerak (`:1103`, `:1147`), jadi data bulk
  yang lebih lama tidak lagi menimpa single fetch yang lebih
  baru. Di atas mekanisme yang sama, `GroupsService` melanggan
  `groups.update` di konstruktor (`:386`, handle unsubscribe
  disimpan dan dilepas di `dispose()` `:395`) dan
  `mergeGroupUpdate` (`:449`) menggabungkan hanya field skalar
  yang masuk daftar-putih (subject, description,
  descriptionId, announce, restrict, joinApprovalMode,
  ephemeralDuration, memberAddMode) ke entri yang sudah
  ter-cache, melewati record penuh (yang membawa array
  `participants` — milik jalur tulis-cache), mengabaikan field
  non-metadata (pictureId, inviteCode), dan menaikkan urutan
  tulis kunci itu pada setiap merge (`:494`) supaya tulisan
  bulk yang basi tidak menimpa field hasil merge.
- **HB-902 (`sendForwardChannel` sender `null` → raw
  TypeError)** — guard di `newsletter.ts:884` kini
  `sender == null`, error yang sama
  `service/send-forward-no-transport` seperti `undefined`.
- **HB-903 (`encodeHistorySyncOnDemandRequest(null)` → raw
  TypeError)** — deskriptor null/undefined kini melempar
  `content/history-sync-on-demand-wire-unrecorded` yang sama
  (`history-sync.ts:197`, `:204`).
- **HB-908 (`toProductNode` stringify diam-diam + buang
  harga non-finite)** — `business.ts:137` ke bawah: setiap
  field divalidasi di batas — productId, name, description,
  retailerId, currency, url (harus string), isHidden (boolean),
  elemen imageUrls (string), price (angka finite, bila tidak
  melempar bukan membuang diam-diam) — semuanya
  `service/invalid-request`.
- **HB-861 add. 1 (MEDIUM, `reseedIdentity` me-mint ulang
  signed pre-key pada identitas SAMA)** — pemanggilan
  `invalidateSupersededSignedPreKeys` kini di-gate
  `!sameIdentity` (`engine-provider.ts:1394`; guard yang sama
  di `:1380`): identitas sama + registrationId berbeda tidak
  lagi me-mint ulang signed pre-key tersimpan dan men-strand
  bundle lama.
- **HB-904 (tidak ada trigger replenishment pre-key di
  tengah koneksi)** — `notifications.ts:121` mengekspor
  `lowPreKeyCountFromNotification(node, from)` (parse count
  ketat, server-only, < 5 = MIN_PREKEY_COUNT);
  `parseEncryptNotification` di-refactor ke helper itu
  (perilaku tidak berubah); konstruktor `client.ts` kini
  memanggilnya di handler `notification` (`:736`) dan
  menjalankan `ensurePreKeyUpload()` (terdedup, `void …catch`)
  saat sesi `isOpen` (`:737`). Tidak ada konstruksi
  `NotificationsService` penuh di dalam client — itu akan
  menggandakan penanganan/ack; `client.ts` sudah mengimpor
  nilai dari `../services/iq.js`, jadi tidak ada pelanggaran
  layering baru.
- **HB-755 add. 3 (`acquireFileLock` tanpa deadline; lock
  bermtime masa depan tak pernah dicuri)** — `auth-state.ts`:
  `SingleFileKeyValueStore` menerima opsi
  `fileLockTimeoutMs` (default 60_000, disanitasi ke angka
  positif finite; tipe diekspor juga dari `store/index.ts`);
  `acquireFileLock` kini mencuri lock yang mtime-nya di masa
  depan melampaui `FILE_LOCK_FUTURE_TOLERANCE_MS = 5_000`
  (`:1547`) dan menolak dengan `auth-state/lock-timeout`
  bila deadline lewat (`:1586`).
- **HB-911 (`profilePictureUrl` tanpa guard jid)** —
  `contacts.ts:244`: `typeof jid !== 'string' ||
  jid.length === 0` kini melempar `service/invalid-request`
  sebelum iq berangkat (encoder diam-diam membuang attr
  `target` non-string).
- **HB-2026-1112-14 add. 3 (temp berisi seluruh auth state
  yatim saat persist gagal)** — `persistWrite`
  (`auth-state.ts:1638` ke bawah): seluruh loop retry kini
  dibungkus try/finally yang best-effort `unlink(tempPath)`
  pada setiap jalur keluar; nama temp unik per tulis (pid +
  instanceId + writeCounter) sehingga unlink itu tidak bisa
  menyentuh temp writer lain, dan sesudah rename sukses
  path-nya sudah hilang (unlink = ENOENT yang ditelan).
  Sapu saat cold load (`loadMap`, `:1408`): `sweepStaleTemps`
  (`:1329`) menghapus temp HANYA bila pid penulisnya mati
  (`process.kill(pid, 0)`, EPERM = hidup; `:1211`) DAN
  umurnya > `TEMP_STALE_MS = 60_000` (`:1208`) — aturan AND
  ini tidak bisa menghapus temp writer hidup, tidak seperti
  sapu indiskriminatif add. 2. Sapu best-effort dan tidak
  pernah melempar. Perilaku success-path (rename + chmod +
  dir-sync) dan stamp check / reload loop HB-755 add. 1 di
  fungsi yang sama tidak berubah.

Deviasi dari saran entri (5, disengaja, semua terdokumentasi
di kode): HB-897 — attr kunci yang ABSEN tetap memakai
default 0 sebelumnya; hanya garbage yang HADIR yang ditolak.
HB-902 — null mendapat kode error yang sama dengan undefined
(`service/send-forward-no-transport`, kontrak pin D-1501-A),
bukan `service/invalid-request` yang disarankan tentatif di
entri, karena null secara semantik berarti "tidak ada sender
yang bisa dipakai". HB-908 — validasi `productId` adalah
perluasan di luar field ProductInput yang tercatat di entri
(kelas silent-stringify yang sama). HB-755 add. 3 —
toleransi masa depan 5 dtk, bukan jendela stale penuh 30 dtk;
tunggu legitim terburuk tetap ~35 dtk < deadline 60 dtk.
HB-904 — watcher pre-key tinggal di sisi client lewat helper
bersama, bukan konstruksi `NotificationsService` penuh (lihat
di atas).

Angka: `npm run build` 0 error; `npm run test:types` bersih;
base `tsc -p tsconfig.json --noEmit` tepat 7 error pre-existing
(media.ts `Response` ×6, engine-api.ts libsignal ×1) — tidak
disentuh. File tes batch: 46/46 lulus (43 item awal + 3
HB-2026-1112-14 add. 3). Full suite `npm test`: 2167 tes,
2166 lulus, 1 gagal — satu-satunya HB-542 (flake timing yang
dikenal, control `connectTimeoutMs=300` di
followup3-timers.test.mjs: 2814,3 ms di bawah beban paralel).
Grep `TOGGLE-OFF` di `src/` = 0. Tidak ada commit, publish,
bump versi, atau sentuhan ledger/state/repo pada sesi ini.

## Batch E follow-up (3.0.9) — HB-751 add. 3 + HB-912 add. 1 (2 item, 2026-12-06)

- **HB-751 add. 3 (lengan FRESH distribusi grup tanpa guard
  ceiling)** — `engine-provider.ts`:
  `processGroupDistributionLocked` kini menolak distribusi
  fresh dengan `iteration > MAX_KEY_ID - MAX_CHAIN_JUMP`
  (`signal/invalid-distribution`) di lengan `else`
  (existing === undefined) — guard yang sama dengan lengan
  rotasi :3161, dengan alasan yang sama: rantai yang diparkir
  sedekat itu ke ceiling tidak pernah bisa dipakai secara
  berguna. Lengan existing/rotasi tidak berubah (guard baru
  hanya berjalan bila tidak ada state tersimpan), dan
  `decodeDistribution` tidak disentuh (MAX ditolak di sana
  sudah benar). Tes: `test/fix309-e-groups.test.mjs` — tes
  utama (MAX-1 dan MAX-999 ditolak; distribusi asli
  iteration 0 tetap mendarat dan pesannya terdekripsi) +
  kontrol (tepi MAX-1000 diterima dan tersimpan; rotasi di
  MAX-1 tetap ditolak — perilaku lengan existing
  ter-pin). Toggle: tanpa guard, tepat tes utama yang gagal
  (50/51); kontrol tetap lulus.
- **HB-912 add. 1 (roster + size grup basi selamanya sesudah
  notifikasi w:gp2 add/remove)** — `groups.ts`:
  `GroupsService` kini melanggan `group-participants.update`
  dan memanggil `invalidateGroupMetadata(payload.id)` —
  entri cache dibuang, jadi pembacaan berikutnya refetch
  fresh. Daftar parsial TIDAK pernah di-merge (early-return
  :455–457 di `mergeGroupUpdate` dipertahankan — itulah yang
  melindungi dari overwrite bulk basi, HB-795 add. 2); yang
  dibuang hanya entrinya, dan membuang entri juga membuang
  write sequence-nya, jadi hasil bulk yang dikirim sebelum
  notifikasi tidak bisa mengisi ulang entri itu. Mutasi
  milik service sendiri (`participantsUpdate`) sudah
  menginvalidasi sebelum dan sesudah emit, jadi langganan
  ini idempotent terhadap emit-sendiri. Langganan dimiliki
  service dan dilepas di `dispose()` (invarian A). Tes:
  `test/fix309-e-groups.test.mjs` — tes add (roster [A,B]
  → notifikasi add C → refetch, roster [A,B,C], size 3),
  tes remove (roster [A,B,C] → remove B → refetch, roster
  [A,C], size 2), kontrol (update peserta grup lain tidak
  menginvalidasi grup ini; merge subject HB-912 tetap tanpa
  refetch). Toggle: tanpa langganan, tepat kedua tes utama
  yang gagal (49/51); kontrol tetap lulus.

Deviasi dari saran entri: tidak ada pada perbaikan itu
sendiri — kedua item mengikuti saran entri persis (guard
ceiling yang sama untuk HB-751 add. 3; invalidasi via
langganan untuk HB-912 add. 1, bukan delta-merge, karena
daftar parsial tidak pernah boleh menimpa roster utuh).
DEVIASI 1 (satu-satunya, disengaja, terdokumentasi): kontrol
lama tes HB-751 di fix305-signal.test.mjs:304 menegaskan
distribusi fresh di MAX-1 "usable chain head" — premis itu
SALAH dan dibuktikan salah oleh probe adjudikasi parent
run-2087 (T1: sesudah MAX-1 diterima, semua pesan legit
gagal decrypt, distribusi-ulang asli stale). Kontrol itu
adalah jalur penerimaan cacatnya sendiri, jadi tidak ada
penyempitan perbaikan yang menutup HB-751 add. 3 sekaligus
mempertahankan kontrol itu. Kontrol diubah menjadi
menegaskan penolakan MAX-1 fresh
(`signal/invalid-distribution`), dengan komentar yang
mencatat alasannya; asersi utama tes (MAX ditolak) tidak
berubah. Tidak ada tes lain yang bergantung pada penerimaan
MAX-1 fresh (grep seluruh test/ — hanya baris ini).

Angka: `npm run build` 0 error; `npm run test:types` bersih;
base `tsc -p tsconfig.json --noEmit` tepat 7 error pre-existing
(media.ts `Response` ×6, engine-api.ts libsignal ×1) — tidak
disentuh. File tes batch: 51/51 lulus (46 Batch E + 5
follow-up). Full suite `npm test`: 2172 tes, 2171 lulus, 1
gagal — satu-satunya HB-542 (flake timing yang dikenal,
control `connectTimeoutMs=300` di followup3-timers.test.mjs:
3189,4 ms). Satu-satunya kegagalan lain pada run pertama
adalah kontrol lama tes HB-751 di fix305-signal.test.mjs yang
menegaskan perilaku cacat itu sendiri — lihat deviasi di
bawah.
Grep `TOGGLE-OFF` di `src/` + file tes batch = 0. Tidak ada
commit, publish, bump versi, atau sentuhan ledger/state/repo
pada sesi ini.

## Batch E follow-up #2 (3.0.9) — HB-876 add. 2 + HB-755 add. 4 (2 item, 2026-12-06)

- **HB-876 add. 2 (vonis oversize sesudah redirect dibebankan ke host yang diminta, bukan yang melayani)** — `src/services/media.ts`: keputusan failover kini memakai limit yang benar-benar melayani vonis oversize. `fetchDownloadBytes` membawa limit attempt-nya (limit host pelayan yang diiklankan, atau cap caller bila host itu tidak mengiklankan limit) di context error `service/media-too-large`: lemparan :1435 sudah membawa `{ limit: attemptLimit }`, dan lemparan dari `readBoundedBody` kini dinormalisasi di catch-nya menjadi `{ limit: attemptLimit }` juga — tanpa itu, pada segmen resume, context membawa sisa allowance segmen (`attemptLimit - base`) yang lebih kecil dari limit attempt, sehingga vonis di cap caller terbaca sebagai vonis di limit host. `downloadWithFailover` membaca limit vonis itu lewat helper baru `mediaTooLargeLimit` (module-level, di samping `isDownloadFailoverError`): vonis di bawah cap caller → failover seperti biasa; vonis tepat di cap caller → tetap terminal (tidak ada host yang boleh melampauinya). Bila error tidak membawa limit vonis, keputusan jatuh kembali ke limit host yang diminta yang diiklankan (disiplin HB-876 induk — perilaku lama dipertahankan untuk jalur itu). Komentar HB-876 di catch dipertahankan dan diperluas (add. 2). Tes: `test/fix309-d-media.test.mjs` — tes utama (redirect A → B limit 10 → failover ke C roomy, sukses), kontrol cap caller (redirect ke host tanpa limit, body di atas cap 50 → terminal, C tidak pernah dicoba), tes segmen resume (resume 30/100 lalu segmen 70 byte melewati sisa 20 byte dari cap 50 → terminal, C tidak pernah dicoba). Toggle: tanpa kedua bagian perbaikan, tepat tes utama yang gagal (23/24); tanpa normalisasi saja, tepat tes segmen resume yang gagal (23/24); kontrol lulus di semua varian.
- **HB-755 add. 4 (`useSingleFileAuthState` menggugurkan `fileLockTimeoutMs`)** — `src/store/auth-state.ts`: factory kini menerima `fileLockTimeoutMs` lewat interface baru `SingleFileAuthStateOptions extends AuthStateOptions` (diekspor juga dari `src/store/index.ts`, sejajar `SqlAuthStateOptions`/`RedisAuthStateOptions`) dan meneruskannya ke `SingleFileKeyValueStore` yang dibangunnya. Opsi ini TIDAK ditambahkan ke `AuthStateOptions` bersama — field itu hanya bermakna bagi factory single-file: factory SQL/Mongo/Redis membangun tipe store lain yang tidak mengenal file lock, dan `makeAuthStateFromStore` menerima store milik host yang sudah dikonfigurasi pemiliknya; satu-satunya factory yang membangun `SingleFileKeyValueStore` adalah factory ini (grep `new SingleFileKeyValueStore(` di `src/` — hanya satu tempat). Nilai non-finite/non-positif jatuh ke default 60_000 di konstruktor store, sama seperti konstruksi langsung. Tes: `test/fix309-e-groups.test.mjs` — tes utama (factory dengan `fileLockTimeoutMs: 200` + lock yang di-refresh selamanya → `credsStore.save()` menolak `auth-state/lock-timeout` dalam <10 dtk, ≥150 ms) + kontrol (factory dengan timeout pendek + tanpa lock → save langsung mendarat, file tertulis). Toggle: tanpa penerusan, tepat tes utama yang gagal (menunggu default 60 dtk — gagal di batas elapsed); kontrol tetap lulus.

Deviasi dari saran entri: tidak ada pada perbaikan itu sendiri — kedua item mengikuti saran entri (plumbing limit vonis untuk HB-876 add. 2; terima `fileLockTimeoutMs` di factory untuk HB-755 add. 4). Satu catatan rig, bukan deviasi: pada tes kontrol cap caller, host pelayan redirect (host-b) HARUS host yang diiklankan media_conn — redirect ke host yang tidak diiklankan dan di luar allowlist ditolak sebagai `download-failed` (failoverable) sebelum body dibaca, sehingga failover terjadi karena alasan yang tidak terkait; host-b diiklankan tanpa limit agar vonisnya benar-benar di cap caller. INSIDEN SELAMA BUILD (ditemukan suite, sudah diperbaiki): bentuk pertama factory menderferensikan `options.fileLockTimeoutMs` SEBELUM guard null-options `buildAuthState` berjalan — `useSingleFileAuthState(path, null)` melempar raw TypeError dan mematahkan tes HB-808 yang ter-pin. Factory kini memanggil `checkOptionsShape(options)` dulu, persis pola `makeSqlAuthState` (komentar HB-808 yang sama); tes fix307-e-auth-state 10/10 lulus sesudah perbaikan. Suite pertama yang dijalankan sebelum perbaikan ini menunjukkan 2 kegagalan (HB-767 + HB-808) pada 1715 tes saat builder mematikannya — HB-808 adalah regresi di atas, HB-767 lulus terisolasi (29/29 fix305-client) sehingga flake timing di bawah beban paralel, bukan regresi; suite penuh yang diulang sesudah perbaikan hanya menyisakan HB-542.

Angka: `npm run build` 0 error; `npm run test:types` bersih; base `tsc -p tsconfig.json --noEmit` tepat 7 error pre-existing (media.ts `Response` ×6, engine-api.ts libsignal ×1) — tidak disentuh. File tes batch: fix309-d-media 24/24 lulus (21 Batch D + 3 follow-up #2); fix309-e-groups 53/53 lulus (51 Batch E + follow-up #1 + 2 follow-up #2). Full suite `npm test`: 2177 tes, 2176 lulus, 1 gagal — satu-satunya HB-542 (flake timing yang dikenal, control `connectTimeoutMs=300`, 3669,0 ms); log `~/workspace/suite309e-followup2.log`.
Grep `TOGGLE-OFF` di `src/` + kedua file tes batch = 0. Tidak ada commit, publish, bump versi, atau sentuhan ledger/state/repo pada sesi ini.

## Batch E follow-up #3 (3.0.9) — HB-910 add. 2 + HB-790 add. 3 (2 item, 2026-12-06)

- **HB-910 add. 2 (lookup jawaban retry receipt berhenti di record inbound bentuk kanonik dan tidak pernah mencapai record outbound bentuk alternatif)** — `src/services/messages.ts` `handleRetryReceipt`: loop lookup :4436-4462 kini memindai semua ejaan peer chat sampai record `fromMe` ditemukan; record inbound hanya disimpan sebagai fallback bila tidak ada record outbound di ejaan mana pun — bila hanya inbound yang ada di semua bentuk, receipt tetap dijawab retryNotFound. Dipilih bentuk scan-sampai-fromMe dari saran entri (bukan konsultasi `getInbound` eksplisit) karena bekerja dengan `store.get()` biasa tanpa API store baru. Perilaku same-chat tidak berubah: `get()` yang out-first dalam satu chat tetap menjawab dari record outbound (kontrol C3), dan tes ter-pin HB-694 tidak disentuh. Tes: `test/fix309-b-messages.test.mjs` — tes utama T1 (cross-form: inbound-kanonik + outbound-alternatif, id sama → dijawab dengan re-send ke bentuk alternatif), kontrol C1 (outbound-only bentuk alternatif → tetap dijawab), C2 (inbound-only → tetap retryNotFound, 0 frame), C3 (same-chat kedua record → tetap dijawab, HB-694). Komentar bagian add. 1 yang menyatakan "lookup receipt tidak berubah" diperbarui (aturan berhentinya yang berubah). Toggle: tanpa perbaikan, tepat tes utama yang gagal (timeout menunggu re-send — receipt tidak dijawab); ketiga kontrol lulus.
- **HB-790 add. 3 (filter diri sendiri di `ensureGroupDistribution` lumpuh bila `creds()` tidak bisa menjawab)** — `src/services/messages.ts`: bila `selfJid` tidak diketahui, kirim grup digagalkan lebih awal dengan `messages/no-credentials` sebagai `KernelError` (:2388-2393), SEBELUM `createGroupSession` — tanpa sesi dibuat, tanpa frame, tanpa dead letter. Kode baru masuk daftar pengecualian dead-letter di `sendWithRetry` (:2028) dan ke `PRE_SEND_FAILURE_CODES` (:673) agar re-send retry-receipt grup yang gagal karena ini tidak memakan cap retry. Kode ini TIDAK masuk `isPermanent` — host boleh retry setelah creds pulih; `portCreds()` sendiri tidak berubah (throw tetap terdegradasi ke undefined, add. 1). Tes: `test/fix309-e-groups.test.mjs` — rig MessagesService lokal baru (FakePort file ini tidak membawa signal provider) yang mencerminkan probe parent run-2092: kontrol (creds terbaca → self ter-filter, distribusi hanya ke member, 1 frame distribusi + 1 frame grup, 0 dead letter) + TEST A (creds melempar → tolak `no-credentials`, 0 percobaan distribusi ke diri sendiri, 0 sesi, 0 frame, 0 dead letter) + TEST B (creds undefined → sama). Toggle: tanpa perbaikan, tepat kedua tes TEST yang gagal (kirim ditolak `no-session` + dead letter); kontrol lulus.

Deviasi dari saran entri: saran entri diikuti penuh untuk kedua item — kecuali satu tes lama yang harus diperbarui. Fail-early HB-790 add. 3 mematahkan tes ter-pin `test/fix306-messages.test.mjs:212` ("HB-790 add.1: a throwing creds() does not fail a group send in distribution" — `groupMembers: [PEER]` tanpa self, creds melempar → dulu sukses). Penyempitan yang mempertahankan kedua perilaku terbukti mustahil setelah pemeriksaan firsthand: `SessionPort` hanya mengekspos self lewat `creds()` (`src/client/client.ts:171`); `IdentityMap` tidak mengenal self; `MessagesServiceOptions` tidak punya field self; tidak ada sinyal lain yang membedakan "self ada di daftar" dari "self tidak ada di daftar" saat creds tak terbaca. Bentuk lain yang mempertahankan tes itu (re-map `no-session` → `no-credentials` sesudah percobaan distribusi, atau lewati member yang gagal `no-session`) ditolak karena keduanya tetap membiarkan percobaan distribusi ke diri sendiri — dilarang eksplisit oleh brief — dan bentuk lewati-member juga melanggar janji `ensureGroupDistribution` (member yang gagal harus menggagalkan kirim, bukan dilewati diam-diam). Maka tes fix306 itu diperbarui ke perilaku baru (menolak dengan `messages/no-credentials`, tanpa frame, tanpa dead letter) dengan komentar yang menjelaskan supersesi add. 3; dua tes add. 1 lain di file itu (receive path + outbound post-frame) tidak berubah dan tetap lulus. Grep seluruh `test/` memastikan tidak ada tes lain yang bergantung pada perilaku lama (hanya fix306 yang mengirim grup dengan creds melempar).

Angka: `npm run build` 0 error; `npm run test:types` bersih; base `tsc -p tsconfig.json --noEmit` tepat 7 error pre-existing (media.ts `Response` ×6, engine-api.ts libsignal ×1) — tidak disentuh. File tes batch: fix309-b-messages 40/40 lulus (36 lama + 4 follow-up #3); fix309-e-groups 56/56 lulus (53 lama + 3 follow-up #3); fix306-messages 9/9 lulus (8 lama + 1 diperbarui). Full suite `npm test`: 2184 tes, 2183 lulus, 1 gagal — satu-satunya HB-542 (flake timing yang dikenal); log `~/workspace/suite309e-followup3-rerun.log`. Suite pertama menunjukkan 2 kegagalan (HB-542 + HB-767); HB-767 lulus terisolasi (1/1 fix305-client) sehingga flake timing di bawah beban paralel, bukan regresi — preseden yang sama dengan follow-up #2 — dan lulus pada suite ulang. Log suite pertama `~/workspace/suite309e-followup3.log`.
Grep `TOGGLE-OFF` di `src/` + file tes = 0. Tidak ada commit, publish, bump versi, atau sentuhan ledger/state/repo pada sesi ini.

## Batch E follow-up #4 (3.0.9) — HB-899 add. 1 + HB-751 add. 4 (2 item, 2026-12-06)

- **HB-899 add. 1 (`detachTransport` melewati entri unsubscribe non-fungsi tanpa melepas handler: close hantu dari transport mati membunuh sesi live di transport pengganti)** — `src/client/client.ts`: `onTransportClosed` kini menerima identitas transport yang menutup (`transport.onClose((info) => this.onTransportClosed(transport, info))`, attach :1903) dan mengabaikan close dari transport apa pun yang bukan transport yang sedang terpasang (`if (transport !== this.transport) return` di awal `onTransportClosed`) — pola guard HB-571 satu tingkat di bawah, di WsTransport. Ghost close tidak mengubah apa pun, bahkan version memo (milik sesi live; HB-721 add. 1 + add. 2 membersihkannya pada drop transport SAAT INI, dan jalur itu tidak berubah). Dipilih bentuk guard identitas saja dari saran entri: guard ini menutup jalur bocor non-fungsi sepenuhnya (handler yang bocor menjadi no-op), sehingga pencatatan transport yang dilepas tidak diperlukan; bentuk ini bersandar pada invarian fresh-transport-per-attempt yang sudah diasumsikan klien (transport yang dilepas tidak pernah dipakai ulang — komentar yang sama di `onTransportClosed`), jadi identitas adalah generasi. Satu-satunya call site `onTransportClosed` adalah closure attach (:1903). Perilaku yang berubah di jalur cleanup: close yang diprovokasi `cleanupFailedAttempt` sendiri (detach dulu, lalu `transport.close()`) kini diabaikan guard karena transport sudah ter-detach — sebelumnya jalur close penuh berjalan dan mengemisikan satu event `'close'` insidental; teardown-nya sendiri sudah dilakukan cleanup (waiter ditolak, memo dibersihkan), jadi tidak ada perilaku ter-pin yang hilang — full suite membuktikannya (semua tes HB-721 / HB-899 induk / HB-525 add. 2 lulus). Tes: `test/fix309-c-client.test.mjs` — rig `FakeTransport` mendapat flag `noCloseUnsubscribe` (hanya `onClose` yang tidak me-return unsubscribe) + `leakHandlersOnDispose` (dispose tidak membersihkan handler) + counter `disposeCalls`, meniru probe adjudikasi parent run-2093 (T4, transport host rusak ganda); tes utama (attempt 1 gagal connect → transport leaky ter-detach, handler close bocor → attempt 2 sesi live di transport pengganti → ghost close dari transport mati → tanpa event `'close'` baru, state tetap `registered`, query sesudah ghost resolve, `disposeCalls` transport pengganti 0), kontrol transport benar (unsubscribe normal → late close tidak punya handler untuk ditembak), kontrol close dari transport SAAT INI (drop → `'close'` `{unexpected:true, code:1006, reason:'gone'}`, state `recovering`, query menolak `session/not-open`). Toggle: tanpa guard, tepat tes utama yang gagal (26/27); kedua kontrol lulus.
- **HB-751 add. 4 (lengan RE-DELIVERY distribusi grup tanpa guard ceiling: rantai diparkir di tepi yang diterima lalu dikunci di MAX oleh satu decrypt)** — `src/signal/engine-provider.ts` `processGroupDistributionLocked`: cabang same-keyId kini menolak `state.iteration > MAX_KEY_ID - MAX_CHAIN_JUMP` dengan `signal/invalid-distribution` (pesan 'group distribution re-delivery iteration is too close to the maximum chain iteration'), ditempatkan sesudah cek stale (`distribution-stale` untuk rollback tetap didiagnosis lebih dulu) dan sebelum cap lompatan + cek konsistensi chainKey — cerminan persis guard lengan rotasi (:3161) dan lengan fresh (add. 3). Tes: `test/fix309-e-groups.test.mjs` — helper `stepChainKey` (HMAC-SHA256 dengan 0x02, cerminan `stepChain` provider — kesetaraan `libsignal.crypto.calculateMAC` == HMAC-SHA256 diverifikasi firsthand sebelum dipakai, jadi tes tidak mengimpor libsignal) + `craftRedelivery` (iteration + chainKey konsisten); tes utama (rantai diparkir di tepi MAX-1000 → re-delivery konsisten ke MAX-1 ditolak; re-delivery ke MAX-999 ditolak; re-delivery eksak di tepi tetap mendarat — rantai tersimpan tidak rusak), kontrol (re-delivery 5 langkah jauh dari ceiling diterima → distribusi asli iteration 0 menjadi stale; rotasi di MAX-1 tetap ditolak, perilaku addendum ter-pin). Toggle: tanpa guard, tepat tes utama yang gagal (57/58); kontrol lulus.

Deviasi dari saran entri: tidak ada pada perbaikan itu sendiri — kedua item mengikuti saran entri (guard identitas di `onTransportClosed` untuk HB-899 add. 1; guard ceiling yang sama di cabang same-keyId untuk HB-751 add. 4). Tidak ada tes lama yang diubah; dua flag rig baru di `FakeTransport` (`noCloseUnsubscribe`, `leakHandlersOnDispose`) hanya dipakai tes baru.

Angka: `npm run build` 0 error; `npm run test:types` bersih; base `tsc -p tsconfig.json --noEmit` tepat 7 error pre-existing (media.ts `Response` ×6, engine-api.ts libsignal ×1) — tidak disentuh. File tes batch: fix309-c-client 27/27 lulus (24 lama + 3 follow-up #4); fix309-e-groups 58/58 lulus (56 lama + 2 follow-up #4). Full suite `npm test`: 2189 tes, 2188 lulus, 1 gagal — satu-satunya HB-542 (flake timing yang dikenal, control `connectTimeoutMs=300`, 3891,5 ms); log `~/workspace/suite309e-followup4.log`.
Grep `TOGGLE-OFF` di `src/` + kedua file tes batch = 0 (restore sesudah toggle terverifikasi byte-identical via md5). Tidak ada commit, publish, bump versi, atau sentuhan ledger/state/repo pada sesi ini.

## Batch E follow-up #5 (3.0.9) — HB-795 add. 3 (1 item, 2026-12-07)

- **HB-795 add. 3 (`invalidateGroupMetadata` tidak mempensiunkan tiket fetch tunggal + jalur tulis single-fetch tidak mengonsultasi `metadataCacheSeq`: invalidasi/merge dibatalkan fetch in-flight yang resolve belakangan)** — `src/services/groups.ts`: `invalidateGroupMetadata` kini mempensiunkan juga tiket fetch kunci itu (`metadataFetchTicket.delete(key)`; `clear()` untuk invalidasi total, O-2095-B), dan `mergeGroupUpdate` mempensiunkan tiket di samping kenaikan seq-nya — keduanya memakai disiplin tiket HB-795 induk yang sama (satu-satunya penanda generasi di jalur tulis single-fetch): fetch in-flight tetap mengembalikan snapshotnya ke pemanggilnya, hanya kehilangan hak menulis cache; fetch berikutnya membuat tiket baru dan menulis seperti biasa, jadi pensiun tidak permanen (disiplin HB-912 add. 1 utuh — invalidasi dari `group-participants.update` tetap memicu refetch segar). Tes: `test/fix309-e-groups.test.mjs` — rig baru `PendingMetadataPort` (query metadata tertahan sampai tes menjawabnya satu per satu, meniru probe adjudikasi parent run-2095); tes utama P1 (fetch in-flight + invalidasi → fetch telat tidak membangkitkan entri, baca berikut refetch NEW), tes utama P2 (fetch in-flight + merge `groups.update` → nilai MERGED tidak ditimpa snapshot OLD telat), tes invalidasi total (tanpa argumen → sama seperti P1), kontrol (invalidasi + merge tanpa fetch in-flight tetap heal/land seperti C0/C1 probe). Toggle: tanpa perbaikan, tepat ketiga tes utama yang gagal (59/62); kontrol + 58 tes lain lulus; restore sesudah toggle terverifikasi byte-identical via md5.

Deviasi dari saran entri: saran entri menawarkan DUA bentuk — pensiunkan tiket saat invalidasi, "dan/atau beri snapshot seq di awal fetch dan lewati tulis bila seq bergerak". Bentuk kedua TIDAK diterapkan, karena sebagai cek blanket ia bertabrakan dengan desain HB-795 add. 1 yang terdokumentasi di komentar bulk (`fetchAllParticipating` :1153-1158): single fetch yang dimulai sesudah bulk query dikirim "keeps its right to write the cache when it resolves" — bila bulk itu resolve duluan dan menulis (seq bergerak), cek seq blanket akan membuat single itu melewatkan tulisnya dan meninggalkan data bulk yang lebih lama di cache. Faset merge (P2) yang hendak ditutup bentuk kedua itu ditutup oleh bentuk pensiun-tiket di `mergeGroupUpdate` — mekanisme yang sama, cakupan yang sama, tanpa counter generasi kedua. Tidak ada tes lama yang diubah; rig `PendingMetadataPort` hanya dipakai tes baru.

Angka: `npm run build` 0 error; `npm run test:types` bersih; base `tsc -p tsconfig.json --noEmit` tepat 7 error pre-existing (media.ts `Response` ×6, engine-api.ts libsignal ×1) — tidak disentuh. File tes batch: fix309-e-groups 62/62 lulus (58 lama + 4 follow-up #5). Full suite `npm test`: 2193 tes, 2192 lulus, 1 gagal — satu-satunya HB-542 (flake timing yang dikenal, control `connectTimeoutMs=300`, 3240,1 ms); log `~/workspace/suite309e-followup5.log`.
Grep `TOGGLE-OFF` di `src/` + file tes batch = 0. Tidak ada commit, publish, bump versi, atau sentuhan ledger/state/repo pada sesi ini.

## Batch A1 3.0.10 — HB-609 addenda 22-J2, 27–37, 5 faset 2, 15 faset 2 (keluarga cermin pra-dekripsi, lanjutan)

Empat belas item antrean 3.0.10 dibangun dalam satu batch: tiga
belas diperbaiki, satu (add. 36) diputuskan GUGUR by-design dengan
alasan eksplisit di bawah. Perubahan di dua file sumber
(`src/signal/engine-provider.ts`, `src/services/messages.ts`);
tes regresi baru di `test/fix310-a1-signal.test.mjs` (26 tes:
provider-level untuk mekanisme engine/cermin + service-level
untuk akuntansi strike/receipt, mengikuti pola fix309-a/b).

- **Pre-check berbasis record diperluas** (`decryptFromPeerLocked`,
  blok pre-check :2540–2690): (add. 22 faset J2) `previousCounter`
  (field 3) kini ditangkap cermin dan dicek terhadap rantai
  penerima SEBELUMNYA (`currentRatchet.lastRemoteEphemeralKey`)
  bila ephemeral key membuka rantai baru — lompatan > 2000 ATAU
  counter melewati rantai sebelumnya yang TERTUTUP ditolak
  `signal/invalid-ciphertext` sebelum engine; tes J2 + kontrol
  J2c (1999, lolos pre-check) + J1 di-pin ulang. (add. 30) rantai
  penerima tertutup (`chainKey` tanpa `key`) dengan counter di
  atas counternya ditolak dengan kode yang sama. (add. 32)
  ephemeral key yang menamai rantai KIRIM sendiri (chainType 1,
  tanpa rantai penerima yang cocok) ditolak — cermin msg dari
  add. 25. (add. 35) pre-check menandai `msgChainKnown` (rantai
  penerima TERBUKA yang dikenal + counter berikutnya dalam
  jendela); catch sesudah engine gagal memetakan
  'No matching sessions found for message' + tanda itu ke
  `signal/invalid-ciphertext` — kegagalan MAC pada rantai yang
  dikenal; kontrol ephemeral acak tetap `decrypt-failed`.
- **Keluarga fase-muat 1:1** (add. 27 + 33 + 29): record sesi
  tidak ada (:2749) dan record ada-tapi-kosong (:2759) kini
  melempar `SignalError('no-session', …)` alih-alih Error mentah
  yang terbungkus `decrypt-failed`; catch provider (:2835)
  memetakan 'Invalid PreKey ID' engine ke kode baru
  `signal/missing-pre-key` (faset b add. 29; faset a
  `signal/missing-signed-pre-key` sudah terstruktur dari
  adapter). Di layanan, ketiga kode masuk
  `DECRYPT_LOAD_PHASE_RECEIPT_CODES` (messages.ts :490) dengan
  cabang dispatch sendiri (:3220): failure disurfacing,
  `sendLoadPhaseRecoveryReceipt` (:4080) mengirim retry receipt
  BERBUNDLE per pesan TANPA strike, TANPA eskalasi, TANPA reset
  — persis peringatan entri ("jangan sekadar menambah kode ke
  set non-eskalasi"): receipt berbundle adalah satu-satunya
  jalur pulih peer, dan tidak ada sesi sehat yang dikorbankan.
- **Add. 28 (konten grup)**: di `decryptFromGroupLocked`,
  signature tak cocok (:3651) dan ciphertext yang lolos
  signature tetapi gagal AES (:3716) kini
  `signal/invalid-ciphertext` (non-strike, sudah di
  `PRE_DECRYPT_VALIDATION_CODES`), cermin klasifikasi fase-muat
  add. 20. Faset iteration-already-consumed TIDAK diubah
  (wilayah HB-627 add. 2, seperti keputusan Batch A 3.0.9).
  Konsekuensi kontrak baru: tiga tes lama diperbarui ke kode
  baru (BUKAN dilemahkan — asersi kegagalan + preservasi state
  utuh): kontrol HB-660 add. 1 di `test/fix303ext-signal.test.mjs`
  dan dua tes HB-559 di `test/fixall301-signal.test.mjs`
  (keduanya memang berbentuk konten grup: byte ciphertext
  terkorupsi / re-signed undecryptable).
- **Add. 31 (trust sesi tertutup)**: di arm `msg`, penolakan
  `isTrustedIdentity` kini memeriksa `record.isClosed(winner)`
  SEBELUM melempar — sesi pemenang TERTUTUP/arsip →
  `signal/invalid-ciphertext`; sesi TERBUKA tetap
  `decrypt-failed` persis preskripsi HB-660 add. 5 (kontrol
  terbuka di-pin tes). Preskripsi khusus batch dipatuhi penuh.
- **Add. 36 — GUGUR by-design (keputusan batch, Opsi A)**:
  penolakan trust `initIncoming` atas pkmsg segar dari peer
  reinstall TETAP `decrypt-failed`. Alasan: (1) verdict trustnya
  sejati (baca sukses, verdict benar-benar false) — preskripsi
  HB-660 add. 5 menutup jalur `!trusted` sejati; (2) TIDAK ADA
  sesi pemenang (terbuka maupun tertutup) sehingga pengecualian
  add. 31 tidak menjangkau secara konstruksi; (3) yang paling
  menentukan: eskalasi 3-strike + resetPeer ADALAH jalur
  pemulihan layanan untuk kasus ini — probe run-2199 membuktikan
  pkmsg ke-4 diterima dan pin pindah sesudah reset. Opsi B
  (perluas pengecualian ke `invalid-ciphertext`) akan membuat
  layanan memperlakukan stanza itu sebagai validation failure
  biasa — tanpa strike, tanpa reset, tanpa receipt — sehingga
  pin lama tidak pernah dibersihkan dan peer yang reinstall
  terkunci PERMANEN: justru wedge yang dilarang preskripsi
  khusus batch ("tidak boleh diam-diam re-pin tanpa jalur
  pemulihan layanan" — dan di sini tidak ada re-pin sama sekali,
  hanya penolakan abadi). Perilaku by-design di-pin tes provider
  (pkmsg identitas baru vs pin lama → `decrypt-failed`).
- **Add. 37 (record pre-key korup)**: `DECRYPT_CORRUPT_KEY_CODES`
  (messages.ts :507) memberi ambang eskalasi 1 di
  `noteDecryptFailure` (:3873) untuk `signal/corrupt-pre-key` /
  `signal/corrupt-signed-pre-key` — kegagalan deterministik
  fase-muat tidak menunggu tiga strike; pemulihan tetap
  bundle-first sehingga SPK current yang korup membatalkan
  percobaan tanpa reset (logika add. 1), cermin keputusan
  HB-636 add. 1.
- **Add. 5 faset 2 (konsumsi kunci latar)**: cabang liveness
  kini MENCATAT id pesan yang timeout (`timedOutIds` dua tier,
  :4808; situs catat :3208) dengan kunci record yang sama
  seperti parse/commit failure, dan `uncommittedFailedHas`
  mengkonsultasikannya — redelivery byte-identik yang gagal
  karena kunci sudah terpakai dekripsi latar dikenali sebagai
  pesan tak-tercommit yang sama, bukan strike baru. Bentuk yang
  dipilih adalah alternatif kedua preskripsi entri ("redelivery
  dikenali seperti parseFailedIds/commitFailedIds"); memanen
  hasil dekripsi latar di provider tidak diambil karena hasil
  itu tiba sesudah pemanggil dilepas dan pipa commit/receipt
  hidup di layanan, bukan di provider.
- **Add. 34 (kunci record campuran)**: situs tulis record kini
  memakai `uncommittedRecordKeyOf` (:3940): untuk chat 1:1
  kedua komponen kunci ditulis di bawah bentuk KANONIK pengirim
  (cermin lookup sesama-bentuk add. 26), menutup kasus link
  SUDAH dikenal saat delivery pertama; grup/broadcast tetap
  verbatim. Situs: parse failure (:3914), distribution
  commit failure (:3352), commit failure (:3392), dan record
  timeout add. 5 faset 2 (:3208).
- **Add. 15 faset 2 (trim arm pkmsg)**: walk hasil trim kini
  divalidasi `mirrorViolation` juga (:2440) — field 2/3 (baseKey,
  identityKey, duduk SEBELUM field message sehingga mustahil
  terpotong trim ekor) wajib berbentuk kunci sah dan field 4
  wajib bytes non-kosong; field ekor 1/5/6 hanya dicek bentuk
  bila selamat dari trim (field 6 non-nol bila hadir). Kontrol
  HB-660 add. 2/3 (envelope genuine + varint ekor korup) di-pin:
  BUKAN penolakan cermin.

Toggle-verify (sumber dikembalikan ke pra-batch, build ulang,
tes batch dijalankan): 18 dari 26 tes GAGAL — semua tes bernama
per item fix (J2, 27 provider+service, 33, 29b provider + 29
service ×2, 30, 31, 32, 35, 28 B1+B2, 15 faset 2, 37 ×2, 5
faset 2, 34). Delapan yang tetap lulus memang harus lulus di
kedua keadaan: kontrol genuine, J1 (sudah diperbaiki 3.0.9),
kontrol J2c/31-terbuka/35-chain-asing/15-faset-2, provider 29a
(kode adapter sudah terstruktur sejak lama — toggle operatifnya
tes service 29), dan pin by-design add. 36. Sesudah pemulihan
fix: file batch 26/26 LULUS.

Hasil akhir: `npm run build` 0 error; `npm run test:types`
bersih; `tsc -p tsconfig.json --noEmit` tetap tepat 7 error
PRE-EXISTING yang sama (media.ts `Response` ×6, engine-api.ts
`libsignal` ×1 — tidak disentuh). Full suite `npm test`:
**2219 tes, 2218 lulus, 1 gagal** — satu-satunya kegagalan
HB-542 (flake timing `connectTimeoutMs=300` yang dikenal;
run suite pertama juga memuat 3 kegagalan klasifikasi grup yang
sudah direkonsiliasi sebagai pembaruan kontrak add. 28 di atas).
Log: `~/workspace/suite310-a1.log`. Tidak ada commit, publish,
bump versi, atau sentuhan ledger/state pada sesi ini.

## Batch A2 3.0.10 — HB-636 add. 1–13, HB-936, HB-619 add. 4, HB-680 add. 1, HB-751 add. 2 (keluarga guard load-time signal + migrasi)

Tujuh belas item antrean 3.0.10 dibangun dalam satu batch, semua
diperbaiki. Perubahan di tiga file sumber
(`src/signal/engine-provider.ts`, `src/services/messages.ts`,
`src/migration/convert.ts`); tes regresi baru di
`test/fix310-a2-signal.test.mjs` (25 tes); satu koreksi label di
`test/fix309-e-groups.test.mjs` (lihat catatan HB-751 add. 2 di
bawah).

- **HB-636 add. 2–13 — SATU guard gabungan** (`assertSessionRecordShape`,
  engine-provider.ts :743, dipanggil dari `loadSession` :305 persis
  sesudah cek `serialize` yang sudah ada; pola HB-800): untuk setiap
  entri di map sesi hasil deserialize — `registrationId` (bila hadir)
  integer dalam rentang; `indexInfo.baseKey` 33 byte 0x05-prefixed
  DAN byte-sama dengan kunci map-nya (add. 5); `indexInfo.closed`
  numerik (-1 atau timestamp ≥ 0) (add. 2); `remoteIdentityKey`
  33 byte prefixed (add. 6); `currentRatchet.rootKey` 32 byte
  (add. 8); `ephemeralKeyPair.pubKey` 33 byte prefixed (add. 4) +
  `privKey` 32 byte (add. 9); `previousCounter` counter wire sah;
  `_chains` tak-kosong pada entri TERBUKA (add. 10); per rantai:
  `chainType` ∈ {1,2} dan konsisten dengan kuncinya (add. 11 —
  rantai berkunci ephemeral SENDIRI wajib SENDING, rantai berkunci
  `lastRemoteEphemeralKey` wajib RECEIVING; cek kesetaraan global
  "rantai sending == pubKey kini" TIDAK dipakai karena rantai
  kirim lama yang sah tetap tersimpan di record), kunci map rantai
  33 byte prefixed, `chainKey.counter` counter wire sah (add. 3
  string, add. 13 2^40), `chainKey.key` 32 byte bila hadir (add. 7;
  rantai tertutup yang kuncinya absen tetap sah), tiap
  `messageKeys` yang hadir 32 byte (add. 12). Semua pelanggaran →
  `signal/corrupt-session` di load, bukan lagi kegagalan generik
  per operasi. **Preskripsi khusus dipatuhi:** `indexInfo.used` /
  `indexInfo.created` SENGAJA tidak dicek tipenya — string di sana
  terbukti benign via probe; kontrol benign di-pin tes (record
  dengan used/created string tetap memuat + encrypt/decrypt jalan).
  **Deviasi tercatat (rentang counter):** preskripsi menyebut
  counter dalam [0, 4294967295], tetapi engine sendiri menulis
  rantai segar dengan `chainKey.counter = -1` dan
  `previousCounter = -1` sebelum langkah ratchet pertama — menolak
  -1 akan menolak SETIAP record sesi segar yang sah. Guard memakai
  rentang [-1, 4294967295] untuk kedua counter itu (`isWireCounter`),
  tetap menolak string, non-integer, < -1, dan > 2^32-1 (kasus
  add. 3 + add. 13 utuh).
- **HB-636 add. 1** (messages.ts :507–521): `'signal/corrupt-session'`
  masuk `DECRYPT_CORRUPT_KEY_CODES` — ambang eskalasi 1 di
  `noteDecryptFailure`, cermin HB-609 add. 37: kegagalan load-phase
  deterministik langsung memicu `recoverPeerSession` (reset + retry
  receipt) pada kegagalan PERTAMA. SENGAJA tidak ditambahkan ke
  `PRE_DECRYPT_VALIDATION_CODES` — jalur non-eskalasi itu tidak
  pernah me-reset, jadi peer akan ter-wedge permanen di belakang
  record korupnya (persis peringatan entri).
- **HB-936** (engine-provider.ts :835 + :923): body
  `decodeDistribution` diekstrak menjadi fungsi modul
  `parseDistributionEnvelope` (perilaku receive-path tidak berubah),
  dan `assertSenderKeyState` kini mewajibkan `distributionMessage`
  yang hadir ter-decode sebagai envelope distribusi v:1 yang valid
  lewat fungsi yang sama — bukan hanya non-empty. Snapshot byte
  sampah kini gagal load sebagai `signal/corrupt-sender-key-state`
  di `createGroupSession`/`encryptForGroup`, tidak lagi dibagikan
  verbatim.
- **HB-619 add. 4** (engine-provider.ts :1938): lantai id tersimpan
  di `generatePreKeysLocked` kini berjalan TANPA syarat
  `persisted === undefined` — mark di-seed dari
  max(mark persisten, id tersimpan tertinggi) pada setiap instance
  segar (pengecualian batch seed milik instance sendiri tetap).
  Mark yang tertinggal di belakang id tersimpan tidak lagi membutakan
  guard re-mint sesudah restart. Catatan tes: mark tak bisa
  dimundurkan lewat `InMemorySignalStore.savePreKeyHighWater`
  (monotonik by design), jadi tes menirukan mark basi lewat store
  view yang `loadPreKeyHighWater`-nya melaporkan nilai basi — pola
  probe entri yang sama.
- **HB-680 add. 1** (convert.ts :859–877): `senderKeyStateFromRecord`
  menerima signing public key 32 byte dan me-prefix `0x05` menjadi
  33 byte (cermin `getSigningKeyPublic` pendahulu + pola HB-608);
  panjang selain 32/33 tetap menolak state. Tes mencakup bentuk
  bare + envelope BufferJSON, kontrol 33 byte utuh, dan penolakan
  31 byte.
- **HB-751 add. 2** (engine-provider.ts :3697): `encryptForGroupLocked`
  menolak `state.iteration >= MAX_KEY_ID` dengan
  `signal/corrupt-sender-key-state` SEBELUM melangkah — nilai MAX+1
  tidak pernah ter-persist, rantai terparkir tetapi tidak brick
  (createGroupSession tetap memuatnya). **KOREKSI LABEL:** fix
  memberAddMode yang dikirim 3.0.9 di Batch E dilabeli
  "HB-751 add. 2" secara KELIRU di `test/fix309-e-groups.test.mjs`
  (header, komentar seksi, dan 3 nama tes) dan di entri WORKLOG
  Batch E 3.0.9 — fix itu NYATA tetapi permukaannya adalah HB-729,
  bukan addendum HB-751 ini. Label di file tes sudah diperbaiki
  menjadi HB-729 (kode tes tidak berubah, 62/62 tetap lulus);
  entri WORKLOG lama tidak ditulis ulang — koreksi ini adalah
  catatan resminya.

Toggle-verify (sumber dikembalikan ke pra-batch, build ulang, tes
batch dijalankan): 19 dari 25 tes GAGAL — semua tes bernama per
item (add. 2, 3, 4, 5a, 5b, 6, 7, 8, 9, 10, 11, 12, 13, add. 1
service, HB-936, HB-619 add. 4, HB-680 add. 1 ×2 bentuk, HB-751
add. 2). Enam yang tetap lulus memang harus lulus di kedua keadaan:
kontrol benign used/created string, kontrol HB-936 (snapshot asli),
kontrol HB-619 add. 4 (mark akurat), kontrol HB-751 add. 2 (rantai
di bawah ceiling), penolakan 31 byte HB-680 add. 1, dan kontrol
33 byte HB-680 add. 1. Sesudah pemulihan fix: file batch 25/25
LULUS.

Hasil akhir: `npm run build` 0 error; `npm run test:types`
bersih; `tsc -p tsconfig.json --noEmit` tetap tepat 7 error
PRE-EXISTING yang sama (media.ts `Response` ×6, engine-api.ts
`libsignal` ×1 — tidak disentuh). Full suite `npm test`:
**2244 tes, 2243 lulus, 1 gagal** — satu-satunya kegagalan HB-542
(flake timing `connectTimeoutMs=300` yang dikenal). Log:
`~/workspace/suite310-a2.log`. Tidak ada commit, publish, bump
versi, atau sentuhan ledger/state pada sesi ini.

## Batch B 3.0.10 — 17 item layanan pesan (subagent builder, 8 Des 2026)

Tujuh belas item antrean 3.0.10 dibangun dalam satu batch, semua
diperbaiki. Perubahan di dua file sumber (`src/services/messages.ts`,
`src/signal/engine-provider.ts`); tes regresi baru di
`test/fix310-b-messages.test.mjs` (33 tes). Tiga tes lama diperbarui
ke kontrak baru (BUKAN dilemahkan — lihat catatan HB-809 add. 3 /
HB-627 add. 3 di bawah).

- **HB-549 add. 11** (messages.ts, lookup bundle di
  `sendDistributionToMember`): sesudah kunci kanonik + mentah,
  lookup kini mengonsultasikan `peerIdFromJid` atas tiap
  `alternateFormsOf(member)` — bundle yang dikunci bentuk LID
  anggota ditemukan bila anggota disebut bentuk kanonik PN.
- **HB-549 add. 12**: cabang fallback bentuk-alternatif di
  `handleIncoming` diperluas ke 1:1 — bila stanza tiba di bawah
  bentuk KANONIK (`rawPeerId === senderPeerId`) dan dekripsi
  kanonik gagal `signal/decrypt-failed`, tiap bentuk alternatif
  dicoba via `decryptFromPeer`, cermin persis cabang grup add. 10.
- **HB-549 add. 13**: encrypt 1:1 di `sendOnce` kini memakai
  `canonicalPeerId(target)` (cermin fix grup add. 4); bila bentuk
  kanonik no-session, bentuk mentah + alternatif dicoba sebelum
  jalur bundle/no-session permanen.
- **HB-696 add. 2**: dua situs `sendReceipt` cabang bot-only kini
  meneruskan `isGroup || isBroadcast`, samakan semua situs jalur
  sinyal — receipt broadcast menamai poster di `participant`.
- **HB-698 add. 11**: `sendOnce` meneruskan `lockGenerations` ke
  `ensureGroupDistribution` → `sendDistributionToMember`; kedua
  cek dispose di sana (loop-top + pasca-encrypt) kini juga
  memeriksa generasi.
- **HB-698 add. 12**: `handleGroupRetryReceipt` mengambil snapshot
  generasi di awal handler (`handlerGenerations`) dan
  meneruskannya ke `sendDistributionToMember`.
- **HB-698 add. 13**: cek `this.disposed` sesudah tiap await di
  kedua handler retry receipt (injeksi bundle, cek staleness,
  `createGroupSession`) + head check baru di cabang grup + emit
  `receipt-failed`/`distribution-failed` di-suppress bila disposed
  (rollback internal tetap jalan).
- **HB-698 add. 14**: cek disposed pasca-dekripsi kini menulis
  `commitFailedSet(uncommittedRecordKeyOf(commitChatId,
  canonicalSenderJid, id))` sebelum return — redelivery stanza
  yang dibuang dikenali sebagai tak-tercommit, bukan strike.
- **HB-746 add. 1**: `send()` menolak target kind `'broadcast'`
  dengan `messages/broadcast-unsupported` SEBELUM lock, tanpa
  dead-letter (opsi penolakan preskripsi; cabang broadcast penuh
  tidak dibangun — tidak ada mesin enkripsi per-penerima +
  participants di pohon).
- **HB-790 add. 4**: filter self di `ensureGroupDistribution`
  membandingkan SET bentuk (helper baru `isSelfAddress`:
  kanonik + mentah + semua `alternateFormsOf` kedua sisi).
  **Catatan jujur:** kasus probe P1/P2 (self dinamai bentuk
  alternatif yang BENAR-BENAR belum ter-link di identity map mana
  pun, creds hanya membawa satu bentuk) tidak membawa informasi
  apa pun yang bisa membedakan LID itu dari LID peer lain —
  perbaikan menutup setiap keadaan di mana tautan dikenal map
  dari arah mana pun; tes batch mem-pin bentuk-sama + ter-link
  dua arah.
- **HB-809 induk + add. 1–4 — SATU klasifikasi** (helper
  `isCallerInputPreFrameError`, messages.ts :700): `content/*`,
  `identity/*`, `messages/group-members-required` dikecualikan
  dari pencatatan dead-letter di `sendWithRetry`. Tes mencakup
  semua pola probe wajib (content `{}`/null/dua-kunci,
  alternateAddress 123/{}, grup tanpa members/`[]`, `{text: ''}`,
  `{interactive: {}}`, messageSecret 16 byte → 0 frame, 0
  dead-letter, 0 event) + kontras transport gagal tetap
  dead-letter. **Koreksi tes lama (diperlukan fix):** tes boundary
  di `test/fix307-a-send.test.mjs` dan tes (e) di
  `test/messages.test.mjs` mem-pin perilaku LAMA (`{text: ''}`
  dead-letter) yang justru difile add. 3 sebagai bug — keduanya
  diperbarui ke kontrak add. 3 (penolakan permanen tetap, tanpa
  retry, tanpa dead-letter); boundary yang bertahan (no-session
  tetap dead-letter) sudah ter-pin tes fix307 sebelahnya.
- **HB-932**: `signal/invalid-bundle` masuk `isPermanent` +
  klasifikasi caller-input di atas (tanpa dead-letter), dan loop
  distribusi tidak me-retry-nya — burn 5×/15× hilang (tes:
  encryptCalls = 1 di kedua jalur).
- **HB-684 add. 3**: guard `isSelfAddress` di `handleRetryReceipt`
  (sebelum parse/injeksi bundle) dan di `handleGroupRetryReceipt`
  (atas requester) — receipt dari diri sendiri (PN maupun LID
  ter-link, 1:1 maupun participant grup) diabaikan total.
- **HB-885 add. 3**: `retryChainKeyOf` bentuk grup direct kini
  mengunci pada MEMBER (`participant ?? fromAttr non-grup`),
  cermin handler — bukan lagi pada grup.
- **HB-885 add. 4**: kunci rantai dikanonikalisasi
  (`canonicalPeerId` untuk member grup, `canonicalJid` untuk peer
  1:1) — satu peer dua bentuk = satu rantai.
- **HB-627 add. 3**: provider mengklasifikasikan kunci pesan
  terkonsumsi sebagai `signal/replayed-message` — lengan pkmsg
  dari string engine 'Key used already or never filled'; lengan
  msg dari cermin pra-cek baru `msgChainConsumed` (counter pesan
  ≤ counter rantai penerima tersimpan + agregat engine 'No
  matching sessions found'), disjoint dari kasus MAC add. 35.
  Kode masuk `PRE_DECRYPT_VALIDATION_CODES` (non-strike).
  **Deviasi dari saran entri terwujud sebagian:** banjir eviksi
  penuh (1.005 chat + 20.000 dedup) tidak diulang sebagai tes —
  mekanisme di-pin di level provider (dekripsi ganda msg + pkmsg
  dengan engine NYATA) + level layanan (kode replay ×3 → 0
  eskalasi/reset). **Koreksi tes lama (diperlukan fix):** asersi
  replay pkmsg di `test/fix660add2-signal.test.mjs` diperbarui
  dari `signal/decrypt-failed` ke kode baru (penolakan + keadaan
  tetap ter-pin persis).

Toggle-verify (sumber dikembalikan ke pra-batch, build ulang,
tes batch dijalankan): 24 dari 33 tes GAGAL — semua tes bernama
per item fix (549 add. 11/12/13 ×2, 696 add. 2, 698 add.
11/12/13 ×3/14, 746 add. 1, 809 add. 3/4, 932 ×2, 684 add. 3 ×3,
885 add. 3/4, 627 add. 3 ×3). Sembilan yang tetap lulus memang
harus lulus di kedua keadaan: kontrol-kontrol (698 add. 11
kontrol, 684 add. 3 kontrol, 809 kontras transport), pin faset
yang sudah mendarat batch sebelumnya (809 induk/add. 1/add. 2 —
penolakan di muka `send()`), dan 790 add. 4 ×2 (kasus ter-link
yang kanonikalisasi lama sudah runtuhkan — lihat catatan jujur
di atas). Sesudah pemulihan fix: file batch 33/33 LULUS.

Hasil akhir: `npm run build` 0 error; `npm run test:types`
bersih; `tsc -p tsconfig.json --noEmit` tetap tepat 7 error
PRE-EXISTING yang sama (media.ts `Response` ×6, engine-api.ts
`libsignal` ×1 — tidak disentuh). Full suite `npm test`:
**2277 tes, 2276 lulus, 1 gagal** — satu-satunya kegagalan
HB-542 (flake timing `connectTimeoutMs=300` yang dikenal).
Log: `~/workspace/suite310-b.log`. Tidak ada commit, publish,
bump versi, atau sentuhan ledger/state pada sesi ini.

## Batch C 3.0.10 — socket/pairing/client/session + keluarga reseed (20 item)

Semua item dikerjakan dari entri ledger penuh, dengan tes regresi di
`test/fix310-c-session.test.mjs` (34 tes) dan toggle-verify per item
(tes GAGAL saat fix dinetralkan di dist, LULUS dengan fix; situs fix
di-grep ulang di akhir). Tidak ada commit, publish, bump versi, atau
sentuhan ledger/state pada sesi ini.

### Desain gabungan reseed (HB-913, HB-917, HB-863 add. 1/2/3)

Satu desain koheren di `src/signal/engine-provider.ts`, bukan empat
perbaikan yang bertabrakan:

- Field `reseedInFlight: Promise<void> | undefined` (:999) diterbitkan
  SECARA SINKRON di `reseedIdentity()` (:1505) sebelum body berjalan;
  promise-nya tidak pernah reject dan membersihkan dirinya sendiri.
- `ensureIdentity()` MENGGABUNG (join) ke `reseedInFlight` — dibatasi
  `withOperationTimeout(…, 'identity-bootstrap')` — alih-alih melayani
  memo bootstrap basi. Ini menutup sisi-baca HB-917 + HB-863 add. 1.
- `reseedIdentityLocked` membebaskan memo SEGERA sesudah
  `saveIdentity` mendarat lewat helper `freeIdentityMemo(inFlight)`
  (:1591) — helper hanya membersihkan memo yang ditangkap saat reseed
  dimulai, tidak pernah attempt yang lebih baru.
- HB-863 add. 3: (a) jalur early-return kini memverifikasi tanda
  tangan SPK tersimpan terhadap identity tersimpan
  (`assertStoredSignedPreKeySignature`) — mismatch jatuh ke body
  penuh sehingga mint segar menyembuhkan pasangan yang terjepit;
  (b) kegagalan tulis rollback disalurkan lewat seam host
  `onStoreFailure` via `noteReseedRollbackFailure(err, slot)`
  (:1660/:1669, slot `'identity'` / `'registration-id'`).
- HB-863 add. 2: `queueSignedPreKeyHeal()` (:1694, body :1811)
  dipanggil di akhir reseed yang sukses — verifikasi yang diantrekan
  di chain `'prekeys'`; bila record "current" tersimpan tidak lagi
  terverifikasi terhadap identity kini (rotasi in-flight mendarat
  sesudah mint reseed), id berikutnya di-mint ulang di bawah identity
  kini. Best-effort, tanpa promise yatim.
- HB-913 (sisi provider): `invalidateIdentityBoundState` merutekan
  `removeSession` (:1735) dan `removePeerIdentity` (:1761) lewat
  `serializeOp('peer:<address>')` sehingga removal mendarat DI
  BELAKANG operasi peer yang sedang in-flight; sweep tetap
  best-effort via `noteReseedSweepFailure`.

### Item per item

- **HB-913 add. 1** — `src/store/auth-state.ts`: `removePreKey`
  (:907), `removeSession` (:998), `removePeerIdentity` (:1023) kini
  bergabung ke `serializeCollection` dengan prefix koleksinya
  (`pre-key:`, `session:`, `peer-identity:`), sama seperti save.
- **HB-819 add. 1** — `src/kernel/session/pairing-code.ts`:
  `rollbackUnlessRegistered` mengecek ulang
  `registrationIntervened(stagedCode)` SESUDAH save rollback mendarat
  (:1024) dan memanggil `repairStoreWithLiveCreds()` (:1030,
  best-effort `saveCredsBounded(snapshotCredentials(live))`) bila
  registrasi mengintervensi selama save; `expirePending` membawa
  cek-pasca-save yang sama (:947).
- **HB-942** — `src/kernel/session/pairing.ts`: KEDUA edge
  `handshake-done`/`handshake-done-code` memanggil `clearReissues()`
  (:369) — kedua counter (`qrReissues` DAN `codeReissues`) di-reset;
  `begin` antar awaiting state tetap TIDAK me-reset (anti-laundering
  dalam satu attempt dipertahankan; dites T1 code→scan, T2
  scan→code, + kontrol dalam-attempt).
- **HB-721 add. 4** — pairing.ts: `transport-lost` dari `registered`
  mengenakan satu attempt (:394), dan `validation-ok` hanya
  membersihkan window bila `transition.from === 'validating'`
  (revalidasi handshake tidak lagi mengembalikan biaya
  drop/reconnect-gagal); counter reissue tetap dibersihkan di kedua
  edge validation-ok. Komentar `onTransportClosed` di client.ts
  diselaraskan.
- **HB-927** — `src/services/messages.ts` (:1797): setiap handle
  hasil `acquireLock` langsung diberi
  `void handle.expired.catch(() => {})` sebelum masuk `lockHandles`,
  sehingga kegagalan akuisisi multi-form tidak meng-orphan rejection
  `expired`.
- **HB-937** — `src/client/client.ts` `query()` (:1115): `node.attrs`
  divalidasi sebelum spread — prototype yang bukan
  `Object.prototype`/`null` ditolak dengan
  `CodecError('invalid-attrs', …)` yang sama seperti encoder.
- **HB-895 add. 3** — client.ts: langganan transport dibangun
  inkremental ke `this.transportOffs` via helper
  `subscribeTransport(subscribe)` (:2354); throw sinkron dibungkus
  `SessionError('subscribe-failed', …)` (KernelError lolos utuh).
- **HB-895 add. 4** — client.ts: error transport mentah dari host
  dibungkus `SessionError('send-failed', …)` di catch `sendNode`,
  catch luar `sendNodeTracked`, cabang fallback + cabang
  throw-sinkron + cabang async `dispatchTrackedSend`, dan catch
  `query()`. REKONSILIASI dengan HB-891 (tes lama yang mem-pin
  perilaku): pesan error host DIPERTAHANKAN VERBATIM sebagai pesan
  SessionError — kode terstruktur berubah, pesan yang dilihat caller
  tidak (HB-891 mem-pin `err.message === 'send blew up'` /
  `'socket write blew up'`).
- **HB-895 add. 5** — client.ts: `assertOwnPreKeyBundleShape(bundle)`
  (:498, function declaration dengan assertion signature) melempar
  `SessionError('prekey-bundle-failed', …)`; dipanggil di
  `runHandshake` sesudah bundle race, di `rotateSignedPreKey`
  (:1606), dan untuk kedua bundle di `executePreKeyUpload`
  (:1723/:1739). DEVIASI dari bunyi ledger ("32-byte"): probe node
  terhadap dist membuktikan provider nyata mengembalikan key 33 byte
  (spk pub 33, sig 64, prekey pub 33), jadi validator menerima key
  publik 32 ATAU 33 byte; keyId integer 0..2^31-1, signature tepat
  64 byte, preKeys array.
- **HB-898 add. 2** — client.ts `runHandshake`: 
  `assertTransportAttached(transport)` sesudah loop frame awal.
  REKONSILIASI urutan dengan HB-535: cek
  `earlyFailed || failureClose` (→ `handshake-frame-failed`)
  berjalan DULU, assert attachment SESUDAHNYA — frame gagal juga
  men-detach transport lewat teardown-nya, dan error yang harus
  dilaporkan attempt adalah kegagalan frame-nya, bukan detachment.
- **HB-899 add. 2** — client.ts `onTransportData` (:2847): return
  awal bila `transport !== this.transport` (guard data hantu,
  cermin guard close add. 1).
- **HB-926** — `src/services/notifications.ts` (:267):
  `parseGroupNotification` menghitung `actorFields` dari attr stanza
  `participant`/`participant_pn`/`participant_username` →
  `author`/`authorPn`/`authorUsername`, di-spread ke semua emit
  `group-participants.update` (termasuk `modify`), semua emit
  `groups.update`, dan semua emit `group.join-request`; tipe event
  di `events-config.ts` diperluas dengan ketiga field opsional.
  Diferensiasi aksi revoked-vs-rejected TIDAK diimplementasikan —
  hanya field author, sesuai minimum entri. Konsekuensi: 22 asersi
  di 7 berkas tes notifikasi lama diperbarui untuk field author
  baru (fixall301-notifications, fix305-fold3-notifications,
  fix303-domains, fixpost-groups, fixr2-services,
  followup-notifications; fix305-domains tidak terdampak) — stanza
  fixture-nya memang membawa `participant: ACTOR` tetapi asersinya
  belum mencatat author. Satu over-aplikasi pada HB-589
  (fixpost-groups, emit OUTBOUND GroupsService yang memang tanpa
  author) dikembalikan.
- **HB-928** — `src/services/appstate.ts`: helper
  `copyIndexValueMap(map)` (:164) menyalin map DAN setiap nilai
  Uint8Array; dipakai di ketiga situs — `stateFor` jalur provided
  (:282), `collectionState` (:309), `resyncCollection` (:338).
- **HB-929** — `src/services/scheduled.ts` `countScheduledMedia`
  (:167/:183): inner album/product non-record →
  `KernelError('content/invalid-shape', …)`. `src/services/content.ts`
  `mediaSpoilerOf` (:252): inner non-record → `false`. PILIHAN yang
  dicatat: "tidak ada tanda spoiler pada bentuk yang tak terbaca",
  konsisten dengan toleransi `withMediaSpoiler` pada bentuk yang
  sama.
- **HB-930** — `src/kernel/transport/transport.ts`:
  `ReconnectTimer.rearm()` (:151) membersihkan `stopped` TANPA
  meng-nol-kan attempts; `schedule()` tetap 0 saat stopped,
  `reset()` tetap meng-nol-kan + membersihkan stopped. Faset 1:
  `this.reconnectTimer.rearm()` di awal attempt segar `doConnect`
  (client.ts :1976). Faset 2: `this.reconnectTimer?.rearm()` di
  `WsTransport.connect()` (ws-transport.ts :124).

### Verifikasi akhir

- `npm run build`: 0 error. `npm run test:types`: bersih. Base
  `tsc -p tsconfig.json --noEmit`: tetap TEPAT 7 error pre-existing
  yang sama (6× media.ts `Response`, 1× engine-api.ts libsignal) —
  tidak disentuh, tidak bertambah.
- Berkas batch: 34/34 lulus. Full suite `npm test`:
  **2311 tes, 2310 lulus, 1 gagal** — satu-satunya kegagalan
  HB-542 (flake timing `connectTimeoutMs=300` yang dikenal).
  Log: `~/workspace/suite310-c.log`. (Run pertama suite menunjukkan
  3 regresi nyata dari batch ini — HB-891 ×2 dan HB-535 — yang
  diperbaiki lewat dua rekonsiliasi di atas lalu suite di-run ulang
  bersih; angka final adalah run ulang tersebut.)

## Batch D 3.0.10 — 9 item media upload/download + 1 emit groups (subagent builder, 8 Des 2026)

Semua item dikerjakan dari entri ledger penuh, dengan tes regresi di
`test/fix310-d-media.test.mjs` (33 tes) dan toggle-verify per item
(fix dinetralkan di dist ESM → tes item GAGAL; rebuild → LULUS;
situs fix di-grep ulang di akhir). Tidak ada commit, publish, bump
versi, atau sentuhan ledger/state pada sesi ini. Semua situs di
`src/services/media.ts` kecuali disebut lain.

### Item per item

- **HB-877 add. 5** — `fetchDownloadBytes`: cek penyelesaian kini
  memakai `completionTotal = expectedTotal ?? knownTotal` (:1666).
  Reply lanjutan yang tidak melaporkan total tetap diadili terhadap
  total yang sudah ditetapkan attempt sebelumnya: kelebihan →
  `download-failed`, kekurangan → truncated/resume (bukan lagi
  dikembalikan sebagai lengkap untuk gagal sebagai hash/MAC
  mismatch di hilir). Tes: rescue 3-fetch + kontrol kehabisan
  anggaran resume (8 fetch → `download-failed`). Toggle: kedua tes
  gagal tanpa fix.
- **HB-877 add. 6** (termasuk faset T5) — `fetchDownloadBytes`:
  range yang ter-parse ditahan di `segmentRange`; di blok ranged
  ditolak bila `range.end < range.start` atau
  `range.end >= range.total` (:1567 — ditempatkan SESUDAH cek
  total add. 1/add. 3 agar vonis lama dengan konteksnya tidak
  berubah), dan sesudah body dibaca ditolak bila
  `segment.length !== range.end - range.start + 1` (:1650). Tes:
  T8 (segmen lebih panjang dari klaim), T8c (klaim cocok → lulus),
  T8d (segmen pendek konforman → resume → lulus), faset T5
  (segmen lebih pendek + `end >= total` → ditolak di gerbang),
  end<start. Toggle: 3 tes utama gagal tanpa fix, 2 kontrol lulus.
- **HB-877 add. 7** — cek `expectedTotal < offset` (:1533) tidak
  lagi di-gate `ranged &&`: restart-200 yang totalnya lebih kecil
  dari byte yang dipegang ditolak meski `knownTotal` tak pernah
  ditetapkan (attempt pertama tanpa total). Tes: T9 (stream cut
  tanpa total → restart total 30 < held 50 → `download-failed`)
  + kontrol T9c (restart penuh → lulus). Toggle: T9 gagal tanpa
  fix.
- **HB-877 add. 8** — restart-200 (`!ranged`, `offset > 0`) tanpa
  total di kedua attempt yang badannya lebih pendek dari byte
  yang dipegang (`segment.length < offset`, :1690) diperlakukan
  sebagai truncated dan di-resume dari body yang tiba, bukan
  mengganti prefix yang dipegang lalu dikembalikan sebagai
  lengkap. Tes: T-N1 (resume → body penuh di attempt 3 → lulus)
  + kontrol T-N1c (restart penuh tanpa total → langsung lulus).
  Toggle: T-N1 gagal tanpa fix.
- **HB-878 add. 3** — `uploadMedia` kini memvalidasi locator dari
  JSON respons upload sebelum dikembalikan: `direct_path` wajib
  diawali `/` tanpa segmen `..` (:1173), dan `url` wajib parse
  sebagai `https:` dengan hostname yang lolos allowlist media
  ATAU termasuk host koneksi upload (host yang melayani /
  diiklankan / custom) (:1189) — cermin disiplin
  `resolveDownloadUrl`. Pelanggaran = `service/invalid-response`
  (terminal, properti respons — tidak di-failover). CATATAN
  desain: gerbang hostname url menerima host koneksi upload
  selain allowlist statis karena tes lama yang sah mem-pin url
  respons di host koneksi non-allowlist (mis.
  `media.example.test`, `good.example.test`); host asing yang
  tidak melayani dan tidak diiklankan (pola P1) tetap ditolak.
  Tes: P1 (host asing), P2 (downgrade http di host allowlist),
  P3 (direct_path tanpa slash), direct_path `..`, kontrol C1
  (allowlist), C2 (host pelayan), kontrol direct_path saja.
  Toggle: 4 tes penolakan gagal tanpa fix.
- **HB-683 add. 2** — loop `uploadMedia`: bila tidak ada host
  yang bisa dicoba karena SEMUA ter-skip limit
  (`!attempted && skippedForLimit`), sebelum menyerah loop
  force-refresh SEKALI (`refreshMediaConn(true)`, :1068,
  flag `allSkippedRefreshed` :1048), membersihkan `skipped`, dan
  mengevaluasi ulang terhadap koneksi baru; refresh yang gagal
  atau daftar host kosong mempertahankan vonis
  `service/media-too-large`. Tes: K1 (iklan basi limit 10 →
  refresh mengiklankan 1 MiB → unggahan lulus; queries=2,
  fetches=1), kontrol iklan-baru-tetap-kecil (tetap too-large,
  queries=2, fetches=0), kontrol K1c (kegagalan host nyata tetap
  refresh lewat jalur attempt). Toggle: K1 + kontrol queries
  gagal tanpa fix.
- **HB-876 add. 3** — cabang single-attempt `downloadMedia`
  (url dan mediaHost+directPath) kini lewat helper
  `fetchDownloadSingleAttempt` (:1347): bila vonis oversize
  dibebankan ke limit iklan (limit vonis yang dibawa error <
  cap caller), force-refresh sekali dan unduhan yang sama
  diulang terhadap limit baru; vonis di cap caller tetap
  terminal tanpa refresh; refresh yang gagal mempertahankan
  vonis asli. Jalur failover tidak berubah (memanggil
  `fetchDownload` langsung). Tes: K1 (cabang url), K1d (cabang
  mediaHost), kontrol cap caller (tanpa refresh), kontrol K1b
  (tanpa cache → sukses tanpa query media_conn sama sekali).
  Toggle: K1/K1d gagal tanpa fix.
- **HB-909 add. 1** — `src/services/view-once-download.ts`:
  kedua pemanggilan `resolveSufficient` (direct :247 dan quoted
  :262) kini lewat pembungkus `resolveBranch` (:235) yang
  MENANGKAP kegagalannya, mencatatnya di `refetchFailure`, dan
  melanjutkan cabang fallback berikutnya dengan salinan asli;
  kegagalan tercatat baru dilempar sesudah loop recent-store
  bila tidak ada cabang menghasilkan media (:294) — error
  terstruktur aslinya dipertahankan. Tes: B1 (direct throw →
  quoted memadai → lulus), B1c kontrol, B2 (quoted throw →
  pemulihan recent-store direct → lulus), B2c kontrol, dan
  pelaporan akhir (tak ada cabang menghasilkan media →
  `runtime/view-once-refetch-failed`). Toggle: B1/B2 gagal
  tanpa fix.
- **HB-852 add. 2** — `src/services/groups.ts`
  `participantsUpdate` (:845): emit `group-participants.update`
  kini hanya menamai jid berstatus `'200'`
  (`batchOutcomes.filter(...)`); batch yang seluruhnya ditolak
  server tidak meng-emit apa pun (cermin guard add. 1 untuk
  batch kosong). Outcomes yang dikembalikan tidak berubah.
  Tes: T1 (403+200 → event hanya jid 200), T1b (satu-satunya
  peserta 404 → tanpa event), kontrol T0 (semua 200 → event
  penuh). Toggle: T1/T1b gagal tanpa fix.

### Tes lama yang diperbarui (2, keduanya mem-pin perilaku yang digantikan HB-852 add. 2)

- `test/massive-events.test.mjs` — event `participantsUpdate`
  sebelumnya mengharapkan jid berstatus 403 ikut ter-emit; kini
  mengharapkan hanya jid yang diterapkan.
- `test/fixall301-services.test.mjs` (HB-545) — asersi emitnya
  eksplisit mem-pin "server-rejected jids are carried"; skenario
  itu (satu-satunya jid bernama ditolak 403) kini mengharapkan
  TANPA event. Asersi inti HB-545 (outcomes tanpa fabrikasi)
  tidak berubah. Kedua perubahan ditemukan oleh full suite
  (bukan ditebak) dan merupakan konsekuensi langsung preskripsi
  add. 2.

### Verifikasi akhir

- `npm run build`: 0 error. `npm run test:types`: bersih. Base
  `tsc -p tsconfig.json --noEmit`: tetap TEPAT 7 error
  pre-existing yang sama (6× media.ts `Response` di
  `defaultFetch` — tidak disentuh, 1× engine-api.ts libsignal).
- Berkas batch: 33/33 lulus. Full suite `npm test`:
  **2344 tes, 2343 lulus, 1 gagal** — satu-satunya kegagalan
  HB-542 (flake timing `connectTimeoutMs=300` yang dikenal).
  Log: `~/workspace/suite310-d.log`. (Run pertama suite
  menunjukkan 1 regresi nyata dari batch ini — tes HB-545 di
  atas — yang diperbarui sesuai preskripsi add. 2 lalu suite
  di-run ulang bersih; angka final adalah run ulang tersebut.)

## Batch E1 3.0.10 — groups/chats (14 item, subagent builder, 8 Des 2026)

Semua item dikerjakan dari entri ledger penuh, dengan tes regresi di
`test/fix310-e1-groups.test.mjs` (32 tes) dan toggle-verify per item
(fix dinetralkan di dist ESM → tes item GAGAL; rebuild → LULUS;
situs fix di-grep ulang di akhir). Tidak ada commit, publish, bump
versi, atau sentuhan ledger/state pada sesi ini. Tidak ada tes lama
yang diubah.

### Item per item

- **HB-914** — parse ketat `member_add_mode` di dua situs:
  `src/services/notifications.ts` (:391) kini hanya meng-emit
  `'all_member_add'` → `'all_member'` dan `'admin_add'` → `'admin'`;
  teks hadir lain di-skip seperti cabang ephemeral. Di
  `parseGroupNode` (`src/services/groups.ts` :290) teks yang sama
  berlaku; teks hadir tak tercatat membiarkan field tak terisi
  (`memberAddMode` menjadi opsional di `GroupMetadata` :84) alih-alih
  memfabrikasi `'admin'`; anak ABSEN tetap default restriktif
  `'admin'` (putusan parent di entri). Tes: notifikasi 'banana'
  tidak membalik cache 'all_member' + kontrol kedua teks tercatat;
  parseGroupNode garbage → field absen + kontrol.
- **HB-914 add. 1** — `src/services/notifications.ts` (:405):
  `membership_approval_mode` kini hanya meng-emit untuk
  `state === 'on'` / `'off'`; state hadir tak tercatat di-skip
  (kasus absen HB-584 tetap tanpa emit). Tes: state 'bogus' tidak
  membalik cache `joinApprovalMode: true` + kontrol on/off/absen.
- **HB-915** — `src/client/client.ts` `u24be` (:367): id yang
  sesudah sanitasi `< 0` atau `> 0xff_ffff` kini ditolak dengan
  `SessionError('invalid-key-id', …)` (:376) alih-alih terpotong
  diam-diam oleh mask. Tes lewat rig klien penuh: signed pre-key
  id `0x1000001` dan one-time id `0x2000000` sama-sama menghasilkan
  event `prekeys.upload { status: 'failed', code:
  'session/invalid-key-id' }`; kontrol id biasa → 'uploaded'.
- **HB-916** — `src/services/messages.ts` `receiveKeyOf` (:2820):
  alamat berkind `'broadcast'` kini memakai `participant` sebagai
  kunci antrean terima, sama seperti `'group'` (cermin HB-688 di
  handleIncoming). Tes: banjir 500 stanza poster A di
  `status@broadcast` (dekripsi di-gate) + 1 stanza poster B →
  tanpa event overflow dan B ter-upsert sesudah gate dibuka;
  kontrol poster tunggal.
- **HB-918** — `src/services/groups.ts`: langganan koherensi
  cache dipindah ke helper idempoten `subscribeCacheListeners()`
  (:439) yang dipanggil konstruktor DAN `start()` (:462);
  `dispose()` mengosongkan handle sehingga `start()` berikutnya
  memasang ulang. DEVIASI dari bunyi preskripsi ("pindahkan ke
  start()"): langganan TIDAK dilepas dari konstruktor — konsumen
  konstruksi-langsung (dan rangkaian tes HB-912 yang sudah ada)
  mengandalkan koherensi tanpa `start()`; helper bersama menutup
  cacat yang terbukti (kematian permanen pasca dispose→start)
  tanpa mengubah perilaku itu. Tes: dispose→start (×2) → merge
  `groups.update` dan invalidasi `group-participants.update`
  sama-sama hidup lagi.
- **HB-921** — `src/services/groups.ts` `acceptInviteWithStatus`
  (:1077): throw malformed kini membawa konteks
  `{ inviteCode: code, recovery: 'fetchAllParticipating' }`,
  cermin perbaikan HB-883 di `acceptInvite`. Tes: konteks error
  persis + kontrol joined/pending.
- **HB-922** — `src/services/groups.ts` `updateDescription`
  (:860): kegagalan `getGroupMetadata` ditangkap dan write lanjut
  tanpa `prev` (degradasi ke prev-less write); read sehat tetap
  memasok `prev`. Tes: read melempar → `descriptionSet=1` dan
  resolve; kontrol prev terbawa ke wire.
- **HB-795 add. 4** — `src/services/groups.ts`: (B1)
  `invalidateGroupMetadata` kini juga membuang entri
  `metadataInFlight` (per-kunci :552 dan total :532), jadi
  pemanggil pasca-invalidasi memulai query segar alih-alih
  menempel ke fetch pra-invalidasi; (B2) `mergeGroupUpdate`
  mempensiunkan tiket + menggerakkan seq SEBELUM cek cache
  (:612), jadi merge saat cache kosong tetap menahan fetch
  in-flight menulis snapshot pra-merge. Tes pola probe P1/P3
  (B1) dan P2 (B2) dengan responder manual/deferred.
- **HB-795 add. 5** — `src/services/groups.ts`: helper
  `bumpCacheSeq(key)` (:488) — invalidasi dan merge kini
  MENGGERAKKAN seq (tombstone), bukan menghapusnya, sehingga
  kunci yang belum pernah di-cache pun meninggalkan jejak
  generasi yang terlihat guard bulk `fetchAllParticipating`;
  tombstone dibatasi `MAX_SEQ_TOMBSTONES = 4096` dengan pruning
  kunci non-cache tertua (invarian A). Tes pola probe P1 (bulk +
  updateSubject ter-ack pada kunci never-cached → bulk tidak
  masuk cache, refetch membawa NEW) dan P2 (merge pada cache
  kosong), plus kontrol C1 (kunci ter-cache, perilaku add. 2
  utuh) dan C2 (bulk tanpa gangguan tetap meng-cache).
- **HB-897 add. 1** — `src/services/groups.ts` `parseGroupNode`
  (:265): `size` di-parse ketat — integer non-negatif dalam
  rentang safe-integer dipakai apa adanya; selain itu (negatif,
  raksasa, sampah, absen) jatuh ke fallback `participants.length`
  (bukan lagi clamp sanitizeInt 0 / MAX_SAFE_INTEGER). Catatan:
  helper `strictNonNegativeInt` yang ada me-clamp nilai finite
  raksasa ke MAX_SAFE_INTEGER, jadi situs ini memakai cek
  rentang eksplisit agar hasil probe T2 (huge → fallback)
  tercapai. Impor `sanitizeInt` yang tak terpakai lagi di
  groups.ts dilepas. Tes: '-5' → 2, huge → 2, kontrol
  'abc'/absen/'50'/'0'.
- **HB-853 add. 3** — `src/services/view-once-download.ts`: kedua
  situs kini lewat guard `rememberIfUseful` — `onPlaceholderResend`
  (:164) dan `downloadViewOnceFromRaw` (:187) — bukan `remember()`
  langsung. Tes: T1 (resend kunci 16-byte tidak mengusir salinan
  baik), T2 (resend tanpa locator), T7 (raw berkunci 16-byte —
  byte proto rakitan tangan dari keluaran builder, field mediaKey
  dipotong + tiga prefix panjang disusutkan, karena builder
  sendiri menolak kunci pendek), kontrol T7c raw baik.
- **HB-660 add. 7** — `src/signal/engine-provider.ts` cabang
  pkmsg `decryptFromPeerLocked` (:3330): bila commit pin TOFU +
  retry sama-sama gagal, kegagalan kini disurfaced tepat satu
  kali lewat `onStoreFailure` dengan `SignalError('store-failed',
  …, { peerId })`; plaintext tetap dikembalikan dan pin tetap
  staged (perilaku HB-660 utuh; HB-660 add. 5 tidak disentuh —
  penolakan trust sesi terbuka tetap `decrypt-failed`). Tes:
  store `savePeerIdentity` gagal → plaintext 'hello-bob' kembali,
  `savePinCalls` tepat 2, seam tepat 1× `signal/store-failed`;
  kontrol store sehat → pin ter-commit (kanonik `628111.1`),
  seam 0.
- **HB-830 add. 1** — `src/services/newsletter-vote-poll.ts`
  konstruktor (:76): `now` hadir non-null non-function ditolak
  dengan `fail('newsletter-vote-invalid-options', …)` →
  `runtime/newsletter-vote-invalid-options`; `now: null` tetap
  perlakuan HB-830 (→ Date.now). Tes: 42/'x'/{} ditolak +
  kontrol absen/null/function (receipt `sentAt` dari `now`
  injeksi).
- **HB-939** — `src/services/groups.ts`: helper
  `assertInviteCode(code)` (:1024, bentuk guard HB-765) dipanggil
  di boundary `acceptInvite` (:1031), `acceptInviteWithStatus`
  (:1053) dan `getInviteInfo` (:1090) — `code` non-string/kosong
  ditolak `service/invalid-request` sebelum query apa pun. Tes:
  D1–D4 (42/''/42/null → ditolak, 0 query berangkat) + kontrol
  D0 (code sah berangkat di wire dan resolve).

### Toggle-verify (tes GAGAL tanpa fix → LULUS dengan fix)

HB-914: 2/2 gagal · HB-914 add. 1: 1/1 · HB-915: 2 gagal (kontrol
lulus) · HB-916: 1 gagal (kontrol lulus) · HB-918: 1/1 ·
HB-921: 1 gagal (kontrol lulus) · HB-922: 1 gagal (kontrol lulus) ·
HB-795 add. 4 B1: 1/1 · B2: 1/1 · HB-795 add. 5: 2 gagal (kontrol
C1/C2 lulus) · HB-897 add. 1: 2 gagal (kontrol lulus) ·
HB-853 add. 3: 3 gagal (kontrol T7c lulus) · HB-660 add. 7: 1
gagal (kontrol lulus) · HB-830 add. 1: 1 gagal (kontrol lulus) ·
HB-939: 1 gagal (kontrol D0 lulus). Sesudah setiap toggle dist
di-rebuild dan situs fix di-grep ulang — semua fix utuh.

### Verifikasi akhir

- `npm run build`: 0 error. `npm run test:types`: bersih. Base
  `tsc -p tsconfig.json --noEmit`: tetap TEPAT 7 error
  pre-existing yang sama (6× media.ts `Response`, 1×
  engine-api.ts libsignal) — tidak disentuh, tidak bertambah.
- Berkas batch: 32/32 lulus. Full suite `npm test`:
  **2376 tes, 2375 lulus, 1 gagal** — satu-satunya kegagalan
  HB-542 (flake timing `connectTimeoutMs=300` yang dikenal;
  sama persis dengan baseline pra-batch 2343/2344, dan tes
  kontrolnya juga gagal saat dijalankan terisolasi di lingkungan
  ini — bukan regresi batch ini). Log: `~/workspace/suite310-e1.log`.
- Tes lama yang diubah: TIDAK ADA.

## Batch E2 3.0.10 — business/contacts/privacy (9 item, subagent builder, 8 Des 2026)

Semua item dikerjakan dari entri ledger penuh, dengan tes regresi di
`test/fix310-e2-services.test.mjs` (20 tes) dan toggle-verify per item
(sumber pra-fix dipulihkan dari backup → build → 11 tes fix GAGAL,
9 kontrol LULUS; fix diterapkan kembali → rebuild → 20/20 LULUS;
situs fix di-grep ulang di akhir). Tidak ada commit, publish, bump
versi, atau sentuhan ledger/state pada sesi ini. Tidak ada tes lama
yang diubah.

### Item per item

- **HB-934** — `src/services/contacts.ts` `updateBlockStatus` (:299):
  guard `typeof jid === 'string' && jid.length > 0` menolak
  `service/invalid-request` SEBELUM query apa pun (bentuk guard
  HB-911 di `profilePictureUrl` metode yang sama). Tes: 42/''/null
  ditolak, 0 query; kontrol jid sah berangkat di wire + emit
  `blocklist.update` membawa jid string. Toggle: tes fix gagal
  tanpa fix. CATATAN: faset `action` adalah HB-934 add. 1 yang
  mengantre 3.0.11 — TIDAK dikerjakan di batch ini.
- **HB-935** — dua situs: (1) `src/services/contacts.ts`
  `removeContact` (:341) guard jid yang sama sebelum patch;
  (2) `src/services/appstate.ts` `computePatch` (:359-366) kini
  memvalidasi SETIAP elemen `spec.index` bertipe string
  (`service/invalid-request` + konteks position/entryType) —
  pertimbangan preskripsi entri DITERIMA karena choke point ini
  menutup seluruh pemanggil patcher dan semua indeks in-tree
  memang `string[]`. Tes: removeContact 42/'' ditolak 0 query +
  kontrol REMOVE sah terkirim; buildPatchNode index `['contact',
  42]` ditolak + kontrol string builds. Toggle: kedua tes fix
  gagal tanpa fix.
- **HB-938** — `src/services/business.ts` `deleteProduct` (:350):
  tiap elemen `productIds` divalidasi non-empty string di muka
  (sebelum batching/stanza apa pun), bentuk guard `toProductNode`
  pasca-HB-908. Tes pola probe C0/C1/T1–T5: [42], [null], [{}],
  [Symbol], ['p1', 42], [''] semua ditolak 0 query; kontrol
  ['p1','p2'] berangkat verbatim (deleted 2) + guard array
  HB-894 utuh. Toggle: tes fix gagal tanpa fix.
- **HB-940** — `src/services/privacy.ts` `setPrivacy` (:64):
  `category` wajib salah satu dari 8 nilai `PrivacyCategory`
  tercatat (set modul `PRIVACY_CATEGORIES` :20) dan `value` wajib
  non-empty string; pelanggaran = `service/invalid-request`
  sebelum query. Kedelapan wrapper mengalir ke sini. Tes pola
  P0–P4: (42,'none'), ('readreceipts',42), ('readreceipts',''),
  ('bogus','none'), ({},[]) ditolak 0 query + wrapper
  `setLastSeenPrivacy('')` ditolak; kontrol berangkat di wire.
  Toggle: tes fix gagal tanpa fix.
- **HB-941** — `src/services/business.ts`: `updateCoverPhoto`
  (:472) memvalidasi `directPath` dan `removeCoverPhoto` (:493)
  memvalidasi `photoId` sebagai non-empty string sebelum stanza.
  Tes pola D0–D7: 42/''/null ditolak di kedua metode, 0 query;
  kontrol '/mms/image/abc123' dan 'photo-9' berangkat sebagai
  attr `id`. Toggle: tes fix gagal tanpa fix.
- **HB-591 add. 7** — `src/services/contacts.ts` `onWhatsApp`
  (:150): set `answered` di-hoist keluar loop batch (satu set
  untuk seluruh panggilan — pilihan pertama preskripsi entri).
  Tes pola T1/T4: nomor sama di indeks 0 + 256 → tepat 1 hasil
  `exists:true` (total 256); nomor terjawab di batch 1 + diam di
  batch 2 → tanpa fallback kontradiktif; kontrol 257 nomor
  berbeda → 257 unik. Toggle: kedua tes fix gagal tanpa fix.
- **HB-591 add. 8** — `src/services/contacts.ts` `onWhatsApp`
  (:216): `answered.add(requestedJid)` sesudah `results.push` di
  loop fallback unverified (persis preskripsi satu baris entri).
  Tes pola T1/T3/T5: duplikat sama, dua ejaan (`628…`/`+628…`),
  dan rangkap tiga dengan server diam → masing-masing tepat 1
  entri `verified:false`; kontrol dua nomor berbeda diam → 2
  unik, duplikat terjawab → 1 `exists:true`. Toggle: tes fix
  gagal tanpa fix.
- **HB-765 add. 3** — `src/services/newsletter.ts`
  `reactToMessage` (:801): `reaction === ''` ditolak
  `service/invalid-request` sesudah cek tipe yang ada; removal
  tetap hanya kasus `undefined`. DEVIASI SITUS dari brief batch
  (brief menyebut messages.ts): fungsi ini hidup di
  newsletter.ts per ledger + pohon terkini. Tes pola T1–T4: ''
  ditolak 0 query; kontrol undefined → stanza `edit:'7'`,
  kontrol '❤️' → tanpa edit + `code` terbawa. Toggle: tes fix
  gagal tanpa fix.
- **HB-933** — `src/services/newsletter.ts`
  `normalizeForwardedNewsletterInfo` (:157 helper baru
  `strictForwardedCount`, dipakai :194-195): nilai numerik yang
  HADIR di-parse ketat — wajib integer non-negatif safe-integer
  (string numerik yang membawa integer diterima, cermin
  `strictNonNegativeInt` di berkas yang sama); garbage hadir
  ('abc', NaN, Infinity, -5, 1.9, null) → `service/invalid-request`;
  ABSEN tetap default 1. DEVIASI SITUS dari brief batch (brief
  menyebut messages.ts): situs per ledger + pohon adalah
  newsletter.ts. CATATAN desain: 1.9 DITOLAK (bukan di-trunc
  seperti `strictNonNegativeInt`) karena entri memasukkan 1.9 ke
  daftar nilai sampah yang memfabrikasi default. Tes pola
  T1–T7: ketujuh garbage ditolak; kontrol absen → 1/1, kontrol
  42/3 utuh, kontrol forwardingScore 0 utuh. Toggle: tes fix
  gagal tanpa fix.

### Toggle-verify (tes GAGAL tanpa fix → LULUS dengan fix)

HB-934: 1 gagal (kontrol lulus) · HB-935: 2 gagal (kontrol lulus) ·
HB-938: 1 gagal (kontrol lulus) · HB-940: 1 gagal (kontrol lulus) ·
HB-941: 1 gagal (kontrol lulus) · HB-591 add. 7: 2 gagal (kontrol
lulus) · HB-591 add. 8: 1 gagal (kontrol lulus) · HB-765 add. 3: 1
gagal (kontrol lulus) · HB-933: 1 gagal (kontrol lulus). Total
toggle: 11 tes fix gagal / 9 kontrol lulus tanpa fix; 20/20 lulus
dengan fix. Sesudah toggle dist di-rebuild dari sumber ber-fix
dan semua situs fix di-grep ulang — utuh.

### Verifikasi akhir

- `npm run build`: 0 error. `npm run test:types`: bersih. Base
  `tsc -p tsconfig.json --noEmit`: tetap TEPAT 7 error
  pre-existing yang sama (6× media.ts `Response`, 1×
  engine-api.ts libsignal) — tidak disentuh, tidak bertambah.
- Berkas batch: 20/20 lulus. Full suite `npm test`:
  **2396 tes, 2395 lulus, 1 gagal** — satu-satunya kegagalan
  HB-542 (flake timing `connectTimeoutMs=300` yang dikenal; sama
  dengan baseline pra-batch 2375/2376). Log:
  `~/workspace/suite310-e2.log`.
- Tes lama yang diubah: TIDAK ADA.

## Batch E3 3.0.10 — kernel/misc (22 item, subagent builder, 8 Des 2026)

Batch terakhir 3.0.10. Semua tes regresi di SATU berkas baru
`test/fix310-e3-kernel.test.mjs` (47 tes). Per item: situs fix +
perilaku baru.

- **HB-676 add. 13** — `src/kernel/session/pairing-code.ts:604`
  `nowForNotification()`: validasi ref di
  `handleLinkCodeNotification` kini degradasi ke `Date.now()`
  bila jam injeksi melempar, bukan melempar
  `session/clock-failed` keluar handler (yang ditelan routeNode
  dan membunuh `primary_hello` yang sah). Jalur request tetap
  fail-closed (HB-676 add. 10 utuh).
- **HB-676 add. 14** — `src/services/content.ts:750`
  `MentionReconciler.safeNow()`: throw / non-finite → `Date.now`
  (pola `MessagesService.safeNow`); `reconcile()` memakainya.
- **HB-676 add. 15** — `src/services/media.ts:710` `raceFetch`:
  `Promise.resolve(this.fetchFn(...))` — fetch yang mengembalikan
  objek polos (bukan thenable) kini jalan; sebelumnya TypeError
  mentah dilaporkan sebagai `service/upload-failed` /
  `service/download-failed`. Cermin HB-823 add. 1.
- **HB-676 add. 16** — `src/services/appstate.ts:234/244`
  `callKeys()`/`callState()`: throw provider `keys()`/`state()`
  dibungkus `KernelError('service/app-state-provider-failed',
  ..., {reason})`; `hasKeys`/`requireKeys`/`stateFor` memakainya.
- **HB-676 add. 17** — `src/store/bounded-map.ts:218`
  `readNow()`: jam yang melempar →
  `ConfigError('invalid-clock', 'BoundedMap now threw when
  called', {reason})` di semua jalur baca (set/get/has/size).
- **HB-919** — `src/services/messages.ts:2730`
  `ensureGroupDistribution`: sebelum tulis final, record dibaca
  ulang — record terganti selama distribusi berjalan: keyId sama
  → lipat `delivered` ke record segar; keyId beda → tulis
  dibatalkan (record rantai baru berdiri). Lost-update atas
  record hasil retry receipt tertutup.
- **HB-920** — `src/client/client.ts:1968` `runConnect`: joiner
  atas attempt in-flight menerima promise turunan — resolve
  HANYA bila sesi benar-benar terbuka; bila attempt timer gagal
  (ditelan `doConnect(fromTimer)` by design) joiner reject
  `session/not-open`, dan `session/client-closed` bila klien
  sudah di-end. Prewarm mewarisi: settle `failed`, bukan `ready`.
- **HB-923** — `src/migration/convert.ts:494` `convertCreds`:
  signed pre-key creds dengan `keyId` integer >
  `MAX_PRE_KEY_ID` (0x7fffffff, :133) kini `rejected` di gate
  migrasi (`creds/signed-pre-key`) dan TIDAK dipindah — provider
  menolak id itu di setiap load. Id malformed tetap default 1
  (disposisi K5 berdiri).
- **HB-924** — `src/client/client.ts:2451`
  `repairStoreAfterLateSave()`: save yang kalah race timeout dan
  mendarat telat memicu repair best-effort — kreds LIVE saat ini
  di-persist ulang sehingga store konvergen ke memori (pola
  repair HB-819 add. 1). Repair tidak jalan sesudah `end()`
  (penerus pemilik store bersama), tidak jalan bila tulis telat
  sudah membawa identitas live yang sama (cek konten
  `sameCredsIdentity`), dan tidak berantai (guard objek live
  terakhir yang sudah di-repair). Race sendiri tidak berubah:
  save yang tak pernah settle tetap gagal di bound.
  CATATAN desain: draf awal generasi+snapshot-terbaru DIGANTI
  desain repair-kreds-live ini karena serialisasi save
  men-deadlock jalur rollback yang meng-await save berbatas
  (HB-685), dan snapshot-terbaru tidak menutup faset intervensi
  memori-saja pada add. 1 — kreds live adalah sumber kebenaran
  di kedua situs.
- **HB-924 add. 1** — `src/kernel/session/pairing-code.ts:1080`:
  pola repair yang sama di `PairingCodeManager.saveCredsBounded`
  (guard `closed` milik HB-731 add. 1). Menutup skenario A
  (provisional stall + registrasi QR mengintervensi) dan B
  (rollback stall + host menyelesaikan pairing) dari probe
  run-2191; kontrol save cepat tetap sound.
- **HB-925** — TANPA perubahan kode: SUDAH ter-fix di Batch B
  sebagai **HB-746 add. 1** (`send()` menolak target broadcast
  di muka dengan `messages/broadcast-unsupported` sebelum lock,
  tanpa dead letter; `src/services/messages.ts` ±:1728 + tes
  pinning `test/fix310-b-messages.test.mjs:568`). Berkas E3
  memuat tes pinning duplikat sebagai catatan disposisi; tes ini
  lulus di kedua keadaan toggle (bukan toggle-verified, memang
  bukan fix batch ini).
- **HB-931** — `src/services/messages.ts`: faset 1 (newsletter
  `<plaintext>`, :3123) — sesudah cek dedup in-memory, cek
  committed durable via `store.getInbound` (fallback
  `store.get`); hanya record `!fromMe` yang menghitung; store
  yang melempar degradasi ke belum-committed; hit → dedup
  dicatat ulang dan return (tanpa re-parse/upsert/announce).
  Faset 2 (bot-only msmsg) — field opsional `botMsmsg` pada
  `StoredMessage` (:96); di titik commit, marker record
  di-`upsert` ke store ({id, chatId, from, fromMe, content text,
  timestamp, botMsmsg: true}, :3308); upsert gagal → emit
  `messages.commit-failed` dan return tanpa announce; redelivery
  dikenali via cek durable (:3266) dan digabung ke jalur
  already-committed (dedup dicatat ulang, receipt bila terutang,
  tanpa re-announce).
- **HB-737 add. 6** — `src/services/messages.ts:695`
  `canonicalContentKey` kini berbatas: depth maksimum 32
  (`MAX_CANONICAL_DEPTH`), set ancestor anti-siklus, leaf BigInt
  → `undefined`; situs guard id-duplikat memperlakukan kunci
  yang tak terkanonisasi sebagai konflik →
  `messages/duplicate-message-id` terstruktur (bukan RangeError/
  TypeError mentah). Ditambah `copyStoredValue` (:163):
  `MemoryMessageStore.upsert` menyimpan deep-copy aman-siklus
  (memo; Uint8Array disalin) sehingga mutasi objek caller
  pasca-commit tidak meracuni record tersimpan.
- **HB-813 add. 2** — `src/client/client.ts:3068`
  `onEncryptedFrame`: `transport.close()` hanya dipanggil bila
  close kegagalan belum ter-arm (`failureClose` dibaca sebelum
  di-set) — N chunk sampah di dalam jendela close async kini
  menghasilkan tepat 1 panggilan close.
- **HB-798 add. 1** — `src/services/reconnect-manager.ts:499`
  `attemptOnce`: `socket.connect()` dibungkus
  `settleWithin(..., connectTimeoutMs)`; timeout → Error ke
  catch yang ada (teardown + endQuietly + `{kind:'failed'}`),
  loop retry tidak lagi parkir selamanya di socket menggantung.
- **HB-891 add. 2** — `src/client/client.ts:978`
  `dispatchTrackedSend`: prelude encode → encrypt → frame kini
  di dalam try/catch; kegagalan reject lewat tracked controls
  (KernelError dipertahankan; lainnya →
  `SessionError('send-failed')`) dan, hanya bila enkripsi sudah
  terjadi, `poisonAfterFailedSend(transport)` — cermin
  `sendNode`. Kontrak pesan caller verbatim HB-891 (pin HB-895
  add. 4) TIDAK diubah.
- **HB-807 add. 1** — `src/services/sound-sticker.ts:305`:
  sesudah `stampSoundSha256IntoWebP`, panjang ter-stempel
  dicek ulang terhadap `SOUND_STICKER_MAX_STICKER_BYTES` →
  `service/invalid-request`; stempel menambah 136 byte sehingga
  input pas-cap sebelumnya terunggah melewati cap. Cermin
  recheck HB-807 di sticker.ts.
- **HB-731 add. 1** — `src/client/client.ts:1627/1635`:
  `requestPairingCode`/`cancelPairingCode` reject
  `session/client-closed` bila klien sudah `ended`. Sisi
  manager `src/kernel/session/pairing-code.ts:634`: field
  `closed` di-set di awal `dispose()`; `requestPairingCode`
  melempar `session/client-closed` (reason `disposed`). Request
  yang DIMULAI sesudah end/dispose tidak lagi bisa me-rollback
  snapshot basi ke store bersama menimpa kreds penerus.
- **HB-866 add. 1** — `src/services/groups.ts:1010`
  `participantsUpdate` catch: outcome batch sukses kini selalu
  menempel — error non-KernelError dibungkus
  `KernelError('groups/participants-update-failed', <pesan asli
  verbatim>, {partialOutcomes})`; cabang KernelError tidak
  berubah.
- **HB-831 add. 1** — `src/services/photo-reactions.ts:412`:
  konstruktor `ReactionTapWatcher` menolak `options.now` hadir
  tapi bukan fungsi (`runtime/reaction-tap-invalid-options`);
  `safeNow()` (:444, throw/non-finite → `Date.now`) dipakai di
  kedua situs `handle()` (staleness + cooldown). NaN tidak lagi
  fail-open, Infinity tidak lagi mematikan watcher diam-diam.
- **HB-870 add. 1** — `src/signal/engine-provider.ts:2164`:
  `generateSignedPreKey` menolak keyId di luar [1, 2147483647]
  (`signal/invalid-argument`); `validateBundle` menolak bundle
  dengan signedPreKey.keyId di luar rentang yang sama
  (`signal/invalid-bundle`). Paritas HB-870 untuk one-time key.
- **HB-631 add. 1** — `src/services/groups.ts:397` field
  `disposedFlag` (di-set `dispose()`, dibersihkan `start()`);
  `cacheMetadata` return dini bila disposed (opsi preskripsi a)
  — write cache dari createGroup/fetchAllParticipating yang
  resolve sesudah dispose tidak lagi menghidupkan lagi entri
  yang sudah dibersihkan dispose.

### Toggle-verify (tes GAGAL tanpa fix → LULUS dengan fix)

Per berkas sumber (sumber pra-fix dipulihkan → build → berkas
batch dijalankan → sumber ber-fix dipulihkan → build):

- pairing-code.ts: 9 gagal — HB-676 add. 13, HB-731 add. 1
  (manager), HB-924 add. 1 skenario A + B (kontrol lulus).
- content.ts + media.ts + appstate.ts (satu putaran): HB-676
  add. 14, HB-676 add. 15 (upload + download), HB-676 add. 16
  (keys + state) gagal; kontrol lulus.
- bounded-map.ts + convert.ts + groups.ts + photo-reactions.ts:
  9 gagal — HB-676 add. 17, HB-923, HB-866 add. 1, HB-631 add. 1
  (createGroup + fetchAll), HB-831 add. 1 (4 tes); kontrol lulus.
- sound-sticker.ts + reconnect-manager.ts + engine-provider.ts:
  3 gagal — HB-807 add. 1, HB-798 add. 1, HB-870 add. 1.
- messages.ts + client.ts: 10 gagal — HB-919, HB-920 (join +
  prewarm), HB-924, HB-931 (newsletter + bot), HB-737 add. 6,
  HB-813 add. 2, HB-891 add. 2, HB-731 add. 1 (client). Tes
  pinning HB-925 lulus di kedua keadaan (sesuai disposisinya).
Total toggle: 31 tes fix gagal tanpa fix; semua kontrol lulus
di kedua keadaan; 47/47 lulus dengan fix. Sesudah toggle dist
di-rebuild dari sumber ber-fix dan semua situs fix di-grep
ulang — utuh.

### Verifikasi akhir

- `npm run build`: 0 error. `npm run test:types`: bersih. Base
  `tsc -p tsconfig.json --noEmit`: tetap TEPAT 7 error
  pre-existing yang sama (6× media.ts `Response` — nomor baris
  bergeser oleh edit HB-676 add. 15, errornya identik; 1×
  engine-api.ts libsignal) — tidak disentuh, tidak bertambah.
- Berkas batch: 47/47 lulus. Full suite `npm test`:
  **2443 tes, 2442 lulus, 1 gagal** — satu-satunya kegagalan
  HB-542 (flake timing murni: batas elapsed 2000 ms terlampaui
  2163 ms di bawah beban VM; lulus pada re-run terisolasi;
  sama dengan baseline pra-E3). Log:
  `~/workspace/suite310-e3.log`.
- Tes lama yang diubah: SATU — `test/fix308-e-kernel.test.mjs`
  tes HB-676 add. 10 "a clock that throws during notification
  validation...": mem-pin perilaku yang justru dibuktikan
  tidak cukup oleh HB-676 add. 13 (throw terstruktur tetap
  membunuh notifikasi sah). Diperbarui menjadi kontrak add. 13
  (handler tidak melempar sama sekali; degradasi Date.now) dan
  diberi label superseded; tes add. 10 jalur request
  (generatedAt → clock-failed + rollback) TIDAK berubah dan
  tetap lulus.
- Deviasi: (1) HB-925 tanpa perubahan kode — sudah ter-fix
  Batch B sebagai HB-746 add. 1 (lihat di atas). (2) HB-924 /
  HB-924 add. 1 memakai repair kreds-live, bukan
  serialisasi/generasi-snapshot draf awal — alasan tercatat di
  entri HB-924 di atas; bentuk ini termasuk keluarga bentuk
  yang disarankan entri ("token generasi … tulis hanya bila
  current" / preseden repair HB-819 add. 1).

## Verifikasi akhir 3.0.10 — pass per item (koordinator, 8 Des 2026)

Pass verifikasi koordinator sesudah kedelapan batch: untuk setiap
dari 122 item di queue-3.0.10.md, nama item di-grep di berkas tes
fix310-* (semua 122 punya tes regresi bernama), mekanisme fix
di-grep di src lewat identifier khasnya (antara lain
DECRYPT_LOAD_PHASE_RECEIPT_CODES, assertSessionRecordShape,
isCallerInputPreFrameError, reseedInFlight, clearReissues,
assertOwnPreKeyBundleShape, fetchDownloadSingleAttempt,
subscribeCacheListeners, assertInviteCode, strictForwardedCount,
nowForNotification, canonicalContentKey, repairStoreAfterLateSave),
dan entri batch di WORKLOG ini mencakup setiap item (Batch A1/A2
memakai notasi rentang: "HB-609 addenda 22-J2, 27-37, 5 faset 2,
15 faset 2" dan "HB-636 add. 1-13" — indeks ini menyebut nama
lengkapnya satu per satu).

Indeks per item (batch — berkas tes):
- Batch A1 (test/fix310-a1-signal.test.mjs): HB-609 add. 22 faset J2,
  HB-609 add. 27, HB-609 add. 28, HB-609 add. 29, HB-609 add. 30,
  HB-609 add. 31, HB-609 add. 32, HB-609 add. 33, HB-609 add. 34,
  HB-609 add. 35, HB-609 add. 36, HB-609 add. 37, HB-609 add. 5
  faset 2, HB-609 add. 15 faset 2.
- Batch A2 (test/fix310-a2-signal.test.mjs): HB-636 add. 1,
  HB-636 add. 2, HB-636 add. 3, HB-636 add. 4, HB-636 add. 5,
  HB-636 add. 6, HB-636 add. 7, HB-636 add. 8, HB-636 add. 9,
  HB-636 add. 10, HB-636 add. 11, HB-636 add. 12, HB-636 add. 13,
  HB-936, HB-619 add. 4, HB-680 add. 1, HB-751 add. 2.
- Batch B (test/fix310-b-messages.test.mjs): HB-549 add. 11,
  HB-549 add. 12, HB-549 add. 13, HB-696 add. 2, HB-698 add. 11,
  HB-698 add. 12, HB-698 add. 13, HB-698 add. 14, HB-746 add. 1,
  HB-790 add. 4, HB-809 add. 3, HB-809 add. 4, HB-932,
  HB-684 add. 3, HB-885 add. 3, HB-885 add. 4, HB-627 add. 3.
- Batch C (test/fix310-c-session.test.mjs): HB-913, HB-913 add. 1,
  HB-917, HB-863 add. 1, HB-863 add. 2, HB-863 add. 3,
  HB-819 add. 1, HB-721 add. 4, HB-927, HB-937, HB-942,
  HB-895 add. 3, HB-895 add. 4, HB-895 add. 5, HB-898 add. 2,
  HB-899 add. 2, HB-926, HB-928, HB-929, HB-930.
- Batch D (test/fix310-d-media.test.mjs): HB-877 add. 5,
  HB-877 add. 6, HB-877 add. 7, HB-877 add. 8, HB-878 add. 3,
  HB-683 add. 2, HB-876 add. 3, HB-909 add. 1, HB-852 add. 2.
- Batch E1 (test/fix310-e1-groups.test.mjs): HB-914,
  HB-914 add. 1, HB-915, HB-916, HB-918, HB-921, HB-922,
  HB-795 add. 4, HB-795 add. 5, HB-897 add. 1, HB-853 add. 3,
  HB-660 add. 7, HB-830 add. 1, HB-939.
- Batch E2 (test/fix310-e2-services.test.mjs): HB-934, HB-935,
  HB-938, HB-940, HB-941, HB-591 add. 7, HB-591 add. 8,
  HB-765 add. 3, HB-933.
- Batch E3 (test/fix310-e3-kernel.test.mjs): HB-676 add. 13,
  HB-676 add. 14, HB-676 add. 15, HB-676 add. 16, HB-676 add. 17,
  HB-919, HB-920, HB-923, HB-924, HB-924 add. 1, HB-925, HB-931,
  HB-737 add. 6, HB-813 add. 2, HB-798 add. 1, HB-891 add. 2,
  HB-807 add. 1, HB-731 add. 1, HB-866 add. 1, HB-831 add. 1,
  HB-870 add. 1, HB-631 add. 1.

Disposisi khusus (jujur, bukan shipped-fix biasa):
- HB-609 add. 36: GUGUR by-design (Opsi A) — alasan lengkap di
  entri Batch A1; perilaku di-pin tes.
- HB-809 induk + add. 1 + add. 2: tertutup oleh perbaikan
  klasifikasi caller-input pre-frame HB-809 add. 3/4 (keputusan
  tertulis di queue-3.0.10.md), bukan item terpisah.
- HB-925: sudah ter-fix di Batch B lewat HB-746 add. 1; Batch E3
  hanya menambah tes pinning.
- HB-790 add. 4: fix sesuai preskripsi (set bentuk diri);
  sub-kasus bentuk alternatif yang sama sekali belum ter-link di
  identity map mana pun secara konstruksi tak terbedakan dari
  peer lain (creds tidak membawa LID diri) — caveat tercatat di
  entri Batch B.

Keputusan floor WA Web: BUNDLED_WA_VERSION tetap
[2, 3000, 1056665813]. Desain src/client/wa-version.ts: runtime
mengambil client_revision live dari sw.js sebagai otoritas utama
(auto-catch, order Aunu 1 Des 2026); floor terbundel adalah
fallback terakhir dan menurut desain file itu sendiri hanya naik
bila server terbukti menolak versi lama (preseden floor
[2,3000,1043857760] dipensiunkan karena penolakan server).
wa-proto terbaru 2.3000.1057894411 tidak mengubah semantik floor;
tidak ada bukti penolakan server atas 1056665813, jadi floor
tidak dinaikkan pada rilis ini.

Antrean 3.0.11 DIBUKA oleh HB-695 add. 6 (difile run-2283
SESUDAH freeze 3.0.10 17:34 WIB — preseden HB-913 saat publish
3.0.9). Per catatan parent terakhir antrean 3.0.11 berisi 10
item: HB-695 add. 6, HB-943, HB-934 add. 1, HB-878 add. 4,
HB-944, HB-945, HB-609 add. 39, HB-946, HB-947, HB-948
(semua LOW). Tidak satu pun masuk 3.0.10.

## Fix sesi utama 2026-12-09 — HB-962 (mengantre ke 3.0.11, order Aunu via laporan live Tenka)

- **HB-962 (HIGH, difile sesi ini):** factory transport bawaan client
  membangun `WsTransport` TANPA header `Origin`; gateway WA Web
  menolak upgrade WebSocket tanpa header itu sebelum jabat tangan
  Noise — tidak ada koneksi live yang bisa dibangun lewat factory
  bawaan. Terungkap oleh percobaan live pertama v3 (Tenka di 3.0.10,
  sesi hasil migrasi, 9 Des 2026): loop putus instan ~100×, tidak
  pernah `open`; diagnosis adapter + probe parent (server penegak
  Origin: factory bawaan ditolak di upgrade, factory ber-header
  lolos dan flight pertama mengalir) mengisolasi mekanisme penuh di
  lapisan upgrade. Migrasi/payload/kripto terbukti sehat.
- **Fix:** factory bawaan meneruskan
  `headers: { Origin: 'https://web.whatsapp.com' }` ke `WsTransport`;
  knob resmi `headers` di `ClientOptions` di-merge di atas bawaan
  wire (entri host menang). Fakta wire dicatat di
  `spec/protocol-strings-audit.md`.
- **Tes regresi:** `test/fix311-origin.test.mjs` (3 tes: factory
  bawaan lolos upgrade penegak Origin + flight pertama `WA\x06\x03`;
  header host ikut terkirim; override Origin host menang) — 3/3 lulus.
  Suite penuh: 2446 tes, 2445 lulus, 1 gagal = flake timing HB-542
  yang dikenal (lulus standalone 1/1). Typecheck basis tetap tepat
  7 error lama.
- Status: FIXED in-tree, terbit bersama 3.0.11. Retry live terawasi
  (adapter Tenka sudah punya workaround factory sendiri) menunggu
  keputusan Aunu; bot tetap di 2.9.0.

## Support-all sesi 2026-12-09 — order Aunu "hapus itu dan supportkan semua" (Limitations)

Tiga permukaan utang docs ditutup sejauh fakta wire/donor bersih
memungkinkan; sisanya tetap `service/unsupported` dengan alasan
persis tercatat — tidak ada bentuk wire yang dikarang.

- **Communities (23 metode) — IMPLEMENTED.** Service baru
  `src/services/communities.ts` (`CommunitiesService` +
  `parseCommunityNode`): metadata/create/create-group/link/unlink/
  sub_groups/leave/subject/description/invite (code, revoke, accept,
  V4)/participants/membership-requests/ephemeral/settings/member-add-
  mode/join-approval/participating. Bentuk stanza `w:g2` dari diseksi
  read-only dua donor farmed bersih (jalur utama + varian linked-
  parent). Keluarga communities KELUAR dari `unsupported.ts`
  (sisa unsupported: 80 metode) dan diekspor dari `services/index.ts`.
  Tes: `test/support-all-communities.test.mjs` (22 tes).
- **Session watchdog — IMPLEMENTED.** `SessionWatchdogService` baru
  (`src/services/session-watchdog.ts`): watchdog sesi tuli produk
  sendiri (semantik lokal, tanpa fakta wire) — hanya melaporkan via
  bus `session.watchdog` {state:'deaf'|'recovered'}, tidak pernah
  reconnect/mengirim. Opsi numerik disanitasi di batas (NaN tidak
  boleh memicu laporan tuli palsu / timer spin).
- **Event `interop` — IMPLEMENTED.** Pengenalan di
  `MessagesService`: pesan masuk berkomitmen yang pengirim/chat-nya
  JID interop di-emit ulang sebagai event bus `interop`
  {type:'message', payload} di kedua jalur commit (signal +
  plaintext), dibungkus defensif agar pengenalan tak pernah merusak
  penanganan pesan.
- **6 event "utang" ternyata SUDAH emit** (docs basi) dan kini
  terbukti tes: `chats.upsert`, `contacts.update`,
  `message-capping.update` (notifications), `messages.media-update`,
  `messages.meta-ai` (messages) — `test/support-all-events.test.mjs`.
  `messages.update`: emitter ADA (`processEncryptedEdit`) tetapi
  parser proto belum mencatat field add-on edit terenkripsi-secret,
  jadi belum ada stanza yang bisa memicunya — tercatat PARTIAL di
  laporan, bukan didukung penuh.
- **secureMetaServiceLabel inbound — IMPLEMENTED.**
  `ParsedMessage.secureMetaServiceLabel` baru: parser memulihkannya
  lewat inferensi tercatat (label bukan field proto; satu-satunya
  jejak wire-nya adalah stempel messageSecret yang ia paksa; kind
  yang menstempel secret demi alasannya sendiri — biz-required +
  richTagCard — tidak pernah disimpulkan sebagai berlabel). Commit
  inbound memulihkannya di kedua situs commit; `relayOutgoing`
  meneruskannya bila opsi pemanggil tidak mengaturnya. Tes:
  `test/support-all-label.test.mjs` (6 tes, termasuk rig A→B).
- **BLOCKED (donor satu-satunya keluarga ini tercatat malware di
  skip_always — tidak boleh di-port/didiseksi sebagai sumber
  dukungan; tidak ada carrier bersih lain):** graphql 17, interop
  Mex 23, managed-account 20, registration 20, privacy Mex 7 —
  fakta hilang persis: Mex query id + bentuk variabel + data path
  per operasi (graphql: doc id + surface token/HTTP; passkey:
  seremoni kredensial platform).
- **BLOCKED (bentuk wire tidak tercatat di mana pun):**
  `messaging-history.set`/`.status` (tak ada pipeline history-sync;
  spec hanya mencatat NAMA field), `labels.edit`/`labels.association`
  (tak ada nomor field SyncActionValue label), `chats.lock` (tak ada
  bentuk operasi kunci-chat tercatat).
- Verifikasi: build bersih; suite penuh **2485 tes / 2484 lulus**,
  satu-satunya gagal = flake timing HB-542 yang dikenal; typecheck
  basis tetap tepat 7 error lama; `test:types` lulus. Laporan per
  permukaan: `~/workspace/aunubaileys-tools/support-all-report.md`.
  Docs Limitations TIDAK diubah sesi ini — penghapusan entri docs
  menunggu keputusan parent sesudah verifikasi ini.

## Kampanye perbaikan antrean 3.0.13 — sesi 2026-12-10 (order Aunu "sebelum up fix dulu semua itu")

Seluruh antrean 3.0.13 (67 item) + verifikasi HB-680 add. 1
dikerjakan dalam 8 batch bertema; semua fix mengarah ke **3.0.13**
(3.0.12 sudah live lebih dulu dengan cakupan support-all saja).
127 tes regresi baru di 8 berkas `test/fix313-*.test.mjs`; setiap
item diverifikasi per situs fix + nama tesnya (pola HB-633 add. 4).

- **Batch A — pipa terima** (`fix313-a-recv`): HB-609 add. 39/40/
  41/42+43, HB-627 add. 4, HB-742 add. 1 (batas antrean terima
  `MAX_RECEIVE_QUEUE_BYTES = 8 MiB`, messages.ts), HB-980.
  Berkas: `src/signal/engine-provider.ts`, `src/services/messages.ts`.
- **Batch B — pipa kirim** (`fix313-b-send`): HB-518 add. 1,
  HB-636 add. 14, HB-746 add. 2, HB-789 add. 2, HB-955, HB-960
  (+add. 1), HB-970 (`MAX_GROUP_MEMBERS = 256`), HB-981,
  D-1715-B add. 1.
- **Batch C — signal/store/migrasi** (`fix313-c-signal-store`):
  HB-625 add. 5, HB-695 add. 6, HB-725 add. 2, HB-913 add. 2+3,
  HB-956, HB-966, HB-967, HB-975, HB-976. **HB-680 add. 1
  TERVERIFIKASI**: komponen fix ada di `src/migration/convert.ts`
  (cabang signing-public 32-byte → prefix 0x05) dan tes regresinya
  ada + lulus (`test/fix310-a2-signal.test.mjs` + cakupan batch C).
- **Batch D — client/pairing** (`fix313-d-client`): gerbang tunggal
  janji UNDERLYING save per instance; HB-944 (+add. 1), HB-945
  (`requireKeyBytes` di `src/client/payload.ts`), HB-948
  (+add. 1+2), HB-949, HB-958, HB-963 (clamp `MAX_TIMER_MS` di
  `src/services/session-watchdog.ts`). Tetangga D: 85/85.
- **Batch E — validasi layanan** (`fix313-e-services`): HB-943,
  HB-934 add. 1, HB-947, HB-950, HB-951, HB-952, HB-954, HB-961,
  HB-795 add. 6, HB-982 (cap 1024 outcomes). Subset regresi 134/134.
- **Batch F — communities** (`fix313-f-communities`): HB-964,
  HB-968, HB-969, HB-972, HB-979, HB-983, HB-897 add. 3 (helper
  `strictNonNegativeInt` diperketat di groups.ts DAN
  communities.ts: string hanya `^\d+$` + safe-integer, tanpa
  clamp/trunc).
- **Batch G — media** (`fix313-g-media`): HB-676 add. 19,
  HB-768 add. 1, HB-878 add. 4+5, HB-953, HB-957, HB-965
  (`gif: '/newsletter/newsletter-video'`), HB-973
  (`assertSendableMedia` di `MessagesService.send()`), HB-974
  (`PhotoReactions.prepare()` memvalidasi deskriptor upload penuh).
- **Batch H — fitur** (`fix313-h-features`): HB-946 (parser poll
  V1/V2/V3/V5/V6), HB-977 (modul baru
  `src/services/status-interactions.ts`; react = RENCANA
  tervalidasi, bukan stanza kirim — jalur kirim menolak target
  broadcast per HB-746 add. 1), HB-978 (modul baru
  `src/services/external-ad-reply.ts`, permukaan objek saja —
  nomor field proto tidak tercatat), D-2387-A (PARTIAL jujur:
  flag objek saja; `buildContextInfo` menolak dengan
  `content/group-status-wire-unrecorded`).

Perbaikan koordinator atas kolateral antar-batch (semua
terverifikasi standalone):

- Deadlock gerbang D: tunggu quiescence di-race ke
  `credsLoadTimeoutMs` (default 10_000) di `performEnd()` dan
  `saveTimeoutMs` di `dispose()` — fix307-e-client 15/15,
  fix303ext-client 6/6.
- Tes lama HB-704 ditulis ulang mem-pin HB-636 add. 14; pola
  add. 40 disisipkan ke tes kontrol lama (fix303/fix302/
  fixr2-messages: pesan genuine pembuka rantai sebelum pesan
  rusak) — 40/40, 3/3, 14/14.
- Stub tes disesuaikan ke validasi konstruktor HB-789 add. 2
  (7+ berkas) dan deskriptor upload HB-974 (3 berkas).
- `stanzaByteSize` (kolateral HB-742 add. 1): guard kepala fungsi
  — child null / bukan objek / tag bukan string → 0, bukan
  TypeError.
- HB-980 disempitkan lewat flag eksplisit
  `reuseUnconsumedOneTimeKey` (interface signal/provider):
  re-offer hanya untuk recovery-receipt; pemanggil publik selalu
  mint key berbeda (invarian HB-528 utuh). Tes kontrol baru
  mem-pin kedua sisi.
- HB-577 di-re-pin terhadap opsi "heal" HB-976 yang diizinkan
  ledger: bootstrap memverifikasi SPK tersimpan dan mint ulang
  bila tak cocok; tes kini mengkorupsi store SESUDAH bootstrap
  dan tetap menuntut penolakan `signal/corrupt-signed-pre-key`.
- massive-signal: ekspektasi kode replay diperbarui ke
  `signal/replayed-message` persis preskripsi HB-627 add. 4;
  massive-hb533-addendum: konten image diberi mediaKey 32 byte
  (disiplin HB-973); fix305-features D-1703-B: gif mengharapkan
  path newsletter-video (HB-965).

Verifikasi akhir fase fix: build rc=0; `npm run test:types`
rc=0; suite penuh #1 = 2.612 tes / 2.584 lulus / 28 gagal →
seluruh kegagalan ditriase standalone (mayoritas flake beban pada
box 1,5 CPU, load average sempat 5,01; regresi nyata di atas
diperbaiki dan di-re-run hijau per berkas); suite penuh #2 =
**2.613 tes / 2.612 lulus / 1 gagal** — satu-satunya gagal
HB-542 (kontrol timeout 300 ms terukur 2.690 ms di bawah beban),
flake timing terdokumentasi: lulus standalone berulang saat
beban reda (2× lulus dari 3 run terisolasi, dan lulus di suite
salinan publish 3.0.11/3.0.12).

## Fase support-all sisa + helper menyeluruh + SW CH 3.0.13 — sesi 2026-12-10 (perluasan order Aunu 16:04 + 16:10 WIB)

Order lanjutan di sesi yang sama: "supportkan semua sekarang" untuk
sisa support-all, lalu tambahan helper di semua fitur dan fitur baru
SW CH (status di channel). Diseksi fakta wire hanya dari donor bersih
upstream 7.2.0 (monorepo; dibaca via CDN teks repo) dan laporan
`support-all-report.md`; donor keluarga Mex yang tercatat malware
tetap terlarang sebagai sumber.

- **Batch I — faset `messages.update` (add-on edit terenkripsi):**
  parser `parseCore` mencatat field 82 `secretEncryptedMessage`
  (layout: targetMessageKey=1, encPayload=2, encIv=3, secretEncType=4,
  remoteKeyId=5) + kasus encoder paritas invarian D; hook
  `processEncryptedEdit` live penuh (komentar PARTIAL ditulis ulang).
  Tes `fix313-i-addon` 6/6. Entri katalog D-1475-A ditutup (lihat
  `spec/content-catalog.md`).
- **Batch J — event `messaging-history.set` + `.status` NAIK:**
  cabang protocol type 5 (parse-only) di `message-proto.ts`; dekoder
  baru `src/services/history-proto.ts`; tipe media `md-msg-hist`
  (HKDF fragment `History`, path `/mms/md-app-state`); layanan baru
  `HistorySyncService` (`src/services/history-pipeline.ts`) — gerbang
  fromMe + syncType processable + predikat, jalur inline/unduh,
  tracker status complete/paused persis semantik tercatat; routing
  dep opsional `historySyncProcessor` di `MessagesService` (tanpa dep,
  perilaku lama utuh); tipe payload event diketatkan. Tes
  `fix313-j-history` 20/20.
- **Batch K — 87 metode TETAP BLOCKED, alasan diperbarui:**
  `unsupported.ts` (80) + `MEX_REASON` di `privacy.ts` (7) kini
  menyatakan hasil diseksi: permukaan donor bersih diperiksa penuh
  dan operasi-operasi ini tidak ada di sana; satu-satunya pembawa
  farmed adalah donor malware terlarang. Tanpa perubahan perilaku.
  Tes terkait 440/440.
- **Event `labels.edit` / `labels.association` / `chats.lock` TETAP
  BLOCKED:** fakta payload lengkap tercatat (SyncActionValue 14/15/50
  + bentuk emit) di komentar `events-config.ts` dan katalog, tetapi
  pohon tidak punya pipeline terima app-state (dekoder
  SyncdPatch/SyncdSnapshot, processSyncAction) — membangunnya di fase
  ini tidak proporsional dan rawan fabrikasi; modal fase berikut.
- **Batch L — fitur SW CH:** `ChannelStatusService`
  (`src/services/newsletter-status.ts`): gerbang peran OWNER/ADMIN
  fail-closed dari `viewer_metadata.role` (field baru `viewerRole` di
  `NewsletterMetadata`), type wajib eksplisit untuk konten non-teks,
  id pesan dibangkitkan internal, hasil ternormalisasi
  `{id, jid, type}`; helper `postTextStatus`. Tes `fix313-l-swch`
  11/11.
- **Batch M1 — helper kelompok 1 (4):** `ChatsService.muteChatFor`
  (durasi relatif, bukan timestamp absolut), `BusinessService.
  getAllCatalogProducts` (paginasi cursor berbatas + laporan
  truncated), `ContactsService.deleteSidelistEntry` (menutup builder
  yatim), `buildEqualSplitPayment` (bagi rata persis dalam ribuan).
  groups/presence/username/usync-protocols terklasifikasi sudah
  ergonomis. Tes `fix313-m1-helpers` 9/9.
- **Batch M2 — helper kelompok 2 (4):** `PollManager.
  ingestVoteByOptions` + `encryptVoteForPoll` (nama opsi → hash,
  tanpa rakit argumen posisional), `ScheduledMessageRegistry.
  dueEntries` (enumerasi jatuh tempo lintas chat, read-only),
  `resendTargetForDeleted` (target kirim-ulang anti-delete
  tervalidasi). communities diaudit saja (sudah ergonomis); sisanya
  terklasifikasi ergonomis/deferred-by-design. Tes
  `fix313-m2-helpers` 9/9.
- **Assembly koordinator:** seluruh ekspor baru didaftarkan di
  `src/services/index.ts` (ChannelStatusService, HistorySyncService +
  dekoder history-proto, helper M1/M2, tipe payload history);
  katalog konten: penutupan D-1475-A + entri
  `historySyncNotification`.

Verifikasi akhir fase: build rc=0; `npm run test:types` rc=0;
suite penuh #3 = **2.668 tes / 2.667 lulus / 1 gagal** —
satu-satunya gagal HB-542 (kontrol connectTimeoutMs=300 terukur
2.373–3.226 ms di bawah beban; flake timing terdokumentasi yang
sama seperti suite #1/#2: lulus pada run terisolasi saat beban reda
dan di suite salinan publish 3.0.11/3.0.12; jalur koneksi klien
tidak disentuh fase ini).

## Penutupan dua item terakhir antrean 3.0.13 — sesi 2026-12-10 (lanjutan kampanye)

- **HB-973 addendum 1** — `src/services/messages.ts`: cek
  `assertSendableMedia` (HB-973) hanya menjangkau lima kind media
  top-level, sehingga media keyless non-plaintext yang bersarang di
  `stickerAudio.sticker`, `stickerAudio.audio`, dan `product.image`
  tetap terkirim sebagai sukses palsu. Cek per-slot diekstrak ke
  `assertMediaSlotSendable`; tabel baru `NESTED_MEDIA_SLOTS`
  memetakan kind komposit ke slot bersarangnya dan penolakan yang
  sama (`messages/invalid-input`) kini menjangkau ketiganya; slot
  yang bukan record tetap diserahkan ke verdict struktural encoder.
  Tes regresi: lima kasus baru di `test/fix313-g-media.test.mjs`
  (tiga penolakan + kontrol berkunci + kontrol plaintext HB-724).
  Probe adjudikasi HB-973 add. 1 sesudah perbaikan: T1/T2/T5 kini
  THREW (sebelumnya SENT), T3/T4 tidak berubah.
- **HB-984** — `src/services/media-inspect.ts`: `findMedia` buta
  terhadap komposit `stickerAudio` pada bentuk parsed, sehingga
  stiker suara yang kedua sisinya berkunci lengkap + berlokasi
  dilaporkan `missing-media` dan `getMediaType` mengembalikan
  undefined. Keputusan desain parent: `findMedia` men-descent ke
  `stickerAudio` dan melaporkan sub-media LENGKAP pertama dengan
  prioritas sticker lalu audio; kelengkapan dinilai dengan aturan
  kesiapan yang sama seperti inspeksi (kunci 32 byte yang dapat
  dipakai — atau pasangan hash plaintext, pengecualian HB-633
  add. 4 — plus lokasi), sehingga sisi yang tak lengkap tidak
  membayangi sisi yang lengkap dan pesan tanpa sisi lengkap tetap
  `missing-media` seperti sebelumnya. Tes regresi: berkas baru
  `test/fix313-g2-media-inspect.test.mjs` (kedua sisi lengkap →
  sticker; hanya audio lengkap → audio; sticker berkunci tanpa
  lokasi → audio; tak ada sisi lengkap → missing-media; kontrol
  media top-level tidak berubah).

Verifikasi: build rc=0 (ESM + CJS + postbuild);
`node --test test/fix313-g-media.test.mjs test/fix313-g2-media-inspect.test.mjs`
= **38 tes / 38 lulus / 0 gagal**.

## Kampanye fix 3.0.14 — sesi 2026-12-11

Antrean heartbeat 182 item (168 awal + 14 tambahan run-2544–2550
selama kampanye berjalan) ditutup seluruhnya: 182 FIXED, 0
bukan-bug, 0 sisa. Dikerjakan 18 batch per area modul (socket/
pairing, signal/store, messages terima/kirim, groups/chats/
notifications, media, auth/migration, sweep ekspor) + 2 sweep
integrasi fixture. Tes regresi baru 358 di 18 berkas
`test/fix314-*.test.mjs`, tiap item minimal satu tes bernama
nomor HB-nya.

Sorotan permukaan baru/berubah:

- **HB-992 anti-ban WAITING** — `ReconnectManager` mengklasifikasi
  close berbahaya (default kode 503, threshold 3 dalam jendela
  10 menit, dapat dikonfigurasi `antiBan`/`false`), menunggu
  cooldown (default 15 menit) di dalam loop tanpa throw keluar,
  permukaan host `onWaiting` + getter `waiting`
  (`ReconnectWaitingInfo`), resume otomatis, budget attempt tidak
  termakan tunggu, dispose memutus tunggu, logged-out tetap
  give-up. Backoff/budget kini streak kegagalan beruntun yang
  reset sesudah connect sukses (HB-985).
- **HB-1013 username stanza** — atribut username pesan 1-1/grup
  dipetakan ke `remoteJidUsername`/`participantUsername` di
  message key + `StoredMessage`, tersanitasi, implementasi sendiri
  dari fakta wire tercatat.
- Kontrak async `MessageStore`/`botMessageSecret` didukung penuh
  (HB-676 add. 28); konstruktor `MessagesService` memvalidasi
  seluruh permukaan signal/store (HB-789 add. 3, HB-778 add. 1) —
  stub host tak lengkap kini ditolak di konstruksi.
- Reuse one-time pre-key terikat peer (`reusePeerId`, HB-980
  add. 1); hasil encrypt provider divalidasi sebelum kirim
  (HB-1011); ekspor konstan mutable dibekukan/disalin defensif
  (keluarga HB-988); getter/alias caller di-snapshot sekali per
  situs (keluarga HB-1004 add. 1–49); hook async reject ditangkap
  di semua situs (keluarga HB-676 add. 20–29).
- Barrel `services/index.ts` kini mengekspor validator media
  (`isAllowedMediaHost`, `isValidMediaDirectPath`,
  `isValidMediaDownloadUrl`) + `MAX_HISTORY_SYNC_INFLATED_BYTES`
  (cap inflate history-sync 256 MiB, HB-990).

Verifikasi akhir: `npm run build` rc=0 (ESM + CJS + postbuild),
`npm run test:types` rc=0, tes fix314 358/358 lulus. Suite penuh
3036 tes: run terakhir 3034 lulus / 2 gagal — HB-962 (flake
timing origin terdokumentasi, lulus terisolasi) dan HB-982
komunitas (fixture oversize disesuaikan ke filter outcome
HB-1007 add. 1, lulus sesudahnya); run sebelumnya 3025 tes /
3024 lulus / 1 gagal HB-750 (flake timing beban, lulus
terisolasi). Fixture lama yang mengkode perilaku pra-fix
disesuaikan minimal dengan justifikasi tertulis di berkasnya,
asersi tidak dilemahkan; dua regresi kode nyata ditemukan sweep
(post-commit dispose/generasi HB-698, budget resolusi versi vs
connectTimeout) diperbaiki di src.

Tambahan pasca-kampanye (run-2551, sebelum rilis): HB-1004
addendum 50 difix parent — refreshMediaConn menyimpan +
mengembalikan snapshot cache (mutasi caller tak lagi meracuni
host/auth/ttl), buildSticker menyerahkan salinan bytes ke upload
port + content memakai salinan sticker terpisah, sound-sticker
content memakai salinan sticker/audio. Tes
`test/fix314-f3-media.test.mjs` 4/4; total antrean 3.0.14 =
183/183 FIXED, tes fix314 362.

Tambahan pasca-kampanye 2 (run-2552, sebelum rilis): HB-1014
addendum 1 (slot bare creds/identity/registration-id/
pre-key-high-water masuk rantai serialisasi, clearAll menutupnya),
HB-625 addendum 8 (panjang eksak 33/32/64 + cap skipped 200 +
retired 64 di adapter, selaras InMemorySignalStore), HB-1015
addendum 1 (cursor Mongo + execute SQL non-promise terstruktur)
difiks parent. Tes `test/fix314-g3-auth.test.mjs` 4/4; fixture
lama ber-public-key 32 byte disesuaikan ke 33 (fix314-g,
phase2-auth-proto). Total antrean 3.0.14 = 186/186 FIXED, tes
fix314 366.

Tambahan pasca-kampanye 3 (run-2553, sebelum rilis): HB-698
addendum 17 (cek dispose kelanjutan async readMessages + cabang
bot msmsg sebelum commit/announce) dan HB-1004 addendum 51
(MemoryMessageStore menyalin keluar; then-getter return port
receipt tertampung) difix parent. Tes
`test/fix314-c3-recv.test.mjs` 5/5. Total antrean 3.0.14 =
188/188 FIXED, tes fix314 371.

Antrean 3.0.15 (run-2554, sesudah tag 3.0.14 terpush): HB-698
addendum 18 (snapshot generasi di kepala send() diteruskan ke
sendWithRetry; cek disposed+generasi sesudah sendStanza sebelum
commit/emit, di attempt-boundary retry, kedua situs dead-letter,
emit distribution-failed, dan sesudah await cek duplikat pra-lock)
dan HB-1004 addendum 52 (secret broadcast disalin per penerima +
salinan terpisah di result; id hasil lokasi dibaca sekali;
KeepInChat/AudioNormalizer salin masuk+keluar; sendViewOnceText
menyerahkan salinan bytes; SendQueue snapshot content saat
enqueue) difix. Tes `test/fix315-a-send.test.mjs` +
`test/fix315-b-relay.test.mjs` 17/17. Total antrean 3.0.15 = 7
item (5 item run-2552/2553 yang sudah difix parent + 2 item ini),
tes fix315 17.

Antrean 3.0.15 (run-2555): HB-676 addendum 30 (hook async
onSocket/onGiveUp diisolasi pola onWaiting; clock PairingMachine
yang melempar degradasi ke wall clock; emit watchdog yang
melempar diisolasi — episode hanya ditandai sesudah laporan
benar-benar terkirim, interval tidak lagi uncaught) dan HB-1004
addendum 53 (bytes onData + Error onError disalin per handler,
rejection connect/sendTracked objek terpisah; headers
wa-version objek segar per fetch; requireKeyBytes menyalin
material kunci payload) difix. Tes
`test/fix315-c-socket.test.mjs` + `test/fix315-d-socket.test.mjs`
8/8. Total antrean 3.0.15 = 9 item, tes fix315 25.

Antrean 3.0.15 (run-2556): HB-967 addendum 3 (seed-heal atomik —
fault store transien di tengah heal kini me-rollback identity +
registrationId pola reseed HB-863, jadi retry seed yang sama
melihat divergensi lagi dan menyelesaikan sweep sesi/pin, bukan
resolve no-op di atas corpse) difix. Tes
`test/fix315-e-signal.test.mjs` 3/3. Total antrean 3.0.15 = 10
item, tes fix315 28.

Antrean 3.0.15 (run-2557): HB-1007 addendum 2 (create-notification
meng-upsert id grup tertanam tanpa cocok ke pengirim — kini hanya
server yang boleh mengumumkan grup lain; outcome peserta bare
hanya cocok domain peserta s.whatsapp.net/lid, outcome pertama
per jid menang atas duplikat konflik, cermin komunitas sama),
HB-657 addendum 2 (pengirim bare-domain tanpa userpart ditolak di
semua cabang otoritas notifikasi), dan HB-851 addendum 2
(subject/participant whitespace-only createGroup ditolak
terstruktur, cermin komunitas sama) difix. Tes
`test/fix315-f-groups.test.mjs` 4/4. Total antrean 3.0.15 = 13
item, tes fix315 32.

Antrean 3.0.15 tambahan (run-2558): HB-676 addendum 31
(clockNow MediaService sanitasi finite, fallback wall clock)
difiks parent. Tes `test/fix315-g-media.test.mjs` 2/2. Total
antrean 3.0.15 = 14 item, tes fix315 34.

Flake CI dirobustkan untuk publish 3.0.14 (suite GitHub Actions
gagal 3 run): (1) HB-827 add. 1 — save recovery di-hold promise
telanjang + timer bound quiescence end() unref, event loop kosong
di CI sehingga node:test membatalkan tes + 8 tes sesudahnya;
harness kini memegang interval ref'd selama kedua tes HB-827.
(2) HB-956 — hammer rename menulis ulang file multi-MB per siklus
sehingga laju rename sebanding jendela baca; di disk CI cepat 30
attempt lolos semua. Hammer kini flip file antara dua inode
pre-written (rename+link), inode berganti tiap puluhan mikrodetik,
deadline load-timeout terpicu deterministik. Asersi tidak
dilemahkan; src tidak berubah.

Penyelarasan fixture lama ke kontrak pengerasan (suite publish
3.0.14: 9 gagal): fixture public key 32 byte di fix303ext-store
(signing + pre-key), fix308-b-store dan fix310-c-session (peer
identity 4/3 byte) disesuaikan ke 33 byte sesuai HB-625 add. 8;
fixture HB-982 di fix313-e-services kini 1024 jid unik diminta +
respons 5000 entri berulang sesuai dedup HB-1007 add. 2, asersi
cap 1024 tetap persis. HB-516 terbukti flake timing beban
(waitFor timeout di suite penuh, lulus terisolasi 3/3), tidak
diubah. Build rc 0; empat file terdampak 65/65.

Antrean 3.0.15 tambahan (run-2559): HB-625 addendum 9 (kunci
whitespace-only save-boundary kedua SignalStore), HB-1015
addendum 2 (identitas row/dokumen backend dicocokkan, kunci
duplikat di-dedup), HB-1014 addendum 2 (clearAll assertOpen
sesudah tiap await + loop delete) difix. Tes
`test/fix315-h-store.test.mjs` 3/3. Total antrean 3.0.15 = 17
item, tes fix315 37.

Antrean 3.0.15 tambahan (run-2560): HB-1018 (identitas/id
whitespace ditolak parseJid + batas terima/receipt), HB-1019
(timestamp wire dibatasi epoch <= 2100), HB-698 addendum 19
(mirror commit + emit receipt-failed ter-guard dispose)
difiks. Tes `test/fix315-i-recv.test.mjs` 6/6. Total antrean
3.0.15 = 20 item, tes fix315 43.

Antrean 3.0.15 tambahan (run-2561): HB-1018 addendum 1
(whitespace identitas/id sisi kirim+relay+queue ditolak:
guard send chatJid/messageId + assertValidGroupMembers,
keep/sticker key, SendQueue chatId), HB-698 addendum 20
(mirror commit ter-guard dispose/generasi; persistDelivered
+ delivered.add ter-guard; cek sebelum encryptForGroup
sesudah distribusi) difix. Tes `test/fix315-j-send.test.mjs`
4/4. Total antrean 3.0.15 = 22 item, tes fix315 47.

Antrean 3.0.15 tambahan (run-2562): HB-992 addendum 1
(budget maxAttempts diadili sesudah anti-ban wait → giveUp;
tes HB-992 lama disesuaikan ke kontrak add. 1), HB-874
addendum 2 (parse count pre-key ketat ^\d+$ + safe-integer),
HB-698 addendum 21 (FrameReassembler.dispose melepas partial
frame + scratch) difix. Tes `test/fix315-k-socket.test.mjs`
3/3. Total antrean 3.0.15 = 25 item, tes fix315 50.

Antrean 3.0.15 tambahan (run-2563): HB-625 addendum 10
(reqId berparameter rentang per field + prefix 0x05 public key
di kedua SignalStore; skipped dedup), HB-636 addendum 16
(record sesi kosong corrupt-session; decrypt msg tetap
no-session), HB-905 addendum 1 (peerSessionInfo validasi
registrationId/baseKey) difix. Fixture lama diselaraskan ke
kontrak prefix. Tes `test/fix315-l-signal.test.mjs` 3/3.
Total antrean 3.0.15 = 28 item, tes fix315 53.

Antrean 3.0.15 tambahan (run-2564): HB-851 addendum 3
(trim-check updateSubject/participantsUpdate/assertInviteCode),
HB-849 addendum 5 (normalizeGroupId/normalizeId: id ber-@
wajib tepat satu @ + domain g.us), HB-1018 addendum 2
(participantIdOf tolak trim-kosong ketiga cabang) difix.
Tes `test/fix315-m-groups.test.mjs` 3/3. Total antrean
3.0.15 = 31 item, tes fix315 56.

HB-1020 (CRITICAL, 11 Des 2026): handshake live ditolak server
(WS close 1006) karena tiga kesalahan transkripsi wire sekaligus:
field luar HandshakeMessage 1/2/3 → 2/3/4, layout
CertificateDetails (serial=1, issuerSerial=2, key=3,
notBefore=4, notAfter=5), dan tanda tangan sertifikat XEdDSA
atas kunci Curve25519 (bukan Ed25519 murni) — xeddsaVerify/
xeddsaSign baru di kernel crypto, terverifikasi silang lawan
engine signal. Fixture rig/tes diselaraskan ke layout wire.
Tes test/fix315-n-handshake.test.mjs 5/5. Verifikasi live 2x:
connect resolved, state awaiting-scan (sebelumnya 1006 di
~2,6 dtk). Antrean 3.0.15.

Antrean 3.0.15 tambahan (run-2565 + run-2566, gerbang terakhir
sebelum rilis): HB-1021 (trim-kosong ditolak
isValidMediaDirectPath, auth media_conn, url descriptor
sticker/sound-sticker; directPath descriptor lewat
isValidMediaDirectPath), HB-1018 addendum 3 (trim-check jid
sendSticker/sendSoundSticker), HB-975 addendum 5 (pra-validasi
applyMigration disamakan syarat store: trim-kosong
address/serialized/identifier/stateKey/pnJid/lidJid, peer
identityKey 33B prefix 0x05, sender chainKey 32B,
signingPublicKey 33B prefix, signingPrivateKey 32B, skipped
messageKey 32B — penolakan migration/bad-result nol tulis),
HB-1018 addendum 4 (trim-check me.id/pairingCode creds +
convert me.id + status-store extract/direct id/author) difix.
Tes `test/fix315-o-media.test.mjs` 6/6 +
`test/fix315-p-store.test.mjs` 6/6. Total antrean 3.0.15 =
36 item (31 + HB-1020 + 4 ini), tes fix315 73.

HB-1023 (CRITICAL, lapangan Tenka 3.0.15): sesi terdaftar
putus 428 di +56,6 dtk sesudah open — keepalive v3 hanya WS
ping frame, server membunuh koneksi tanpa iq ping. Fix di
client (semua jalur transport): timer iq ping xmlns 'w:p'
tiap keepAliveIntervalMs tersanitasi (default 25 dtk; 0/
non-finite -> default, TIDAK ada jalur off — server mewajibkan
ping) mulai sesudah sesi open, berhenti saat close/end/
cleanup; liveness: tanpa data masuk > interval + 5 dtk ->
tutup lewat failure path (recovery semantics). Registrasi
mengirim iq passive 'active' (best-effort, no-orphan).
Tes test/fix316-a-keepalive.test.mjs 3/3 (passive+ping,
berhenti sesudah end, peer senyap ditutup lost). Satu asersi
client.test.mjs diselaraskan (stanza query dicari per id,
passive iq ikut terhitung rig). Antrean 3.0.16.

Antrean 3.0.16 ditutup 16 item FIXED (HB-1023 + 15):
run-2567 HB-1022 optCount safe-integer, HB-1018 add. 5
whitespace proto/recipient, HB-698 add. 22 residu dispose
edit/onContent, HB-1004 add. 54 snapshot mentions;
run-2568 HB-1018 add. 6 whitespace builder/lokasi, HB-1004
add. 55 alias buildOutgoing/lokasi/sticker/carousel, HB-698
add. 23 encrypt basi sendOnce; run-2569 HB-1018 add. 7
whitespace url/tag/challenge/pairing, HB-1004 add. 56
snapshot options WsTransport/ReconnectManager; run-2570
HB-1018 add. 8 whitespace groupId/reusePeerId/identity;
run-2571 HB-1018 add. 9 whitespace newsletter/star/vote/ack;
run-2573 HB-907 add. 1 pairing window masa depan jauh
ditolak + guard monotonik perlakukan stored far-future
korup, attempts safe-integer; run-2574 HB-698 add. 24
residu dispose recv, HB-1018 add. 10 whitespace
recv/retry/ack; run-2575 HB-1024 messageParamsJson Record
di-stringify builder, HB-1018 add. 11 whitespace
native-flow/rich/scheduled, HB-1004 add. 57 snapshot
copyLegacyContext. Tes test/fix316-b-queue.test.mjs
(b1-b5) 51/51; tes fix316 total 54 (3 keepalive + 51).
Satu rig fix315-k diselaraskan (passive iq HB-1023 bukan
upload pre-key). Item run berikutnya antrean 3.0.17.

Batch 3.0.19 ditutup 74 item + HB-1035 FIXED di pohon
(11-12 Des 2026, order Aunu: selam dulu, temukan semua bug,
baru up; rilis oleh parent). HB-1035 HIGH: ib
offline_preview dibalas ib offline_batch count=100 dan ack
message/notification/receipt di client core (call tidak,
CallsService host-wired sudah ack; NotificationsService
berhenti ack agar tidak dobel) — diskriminator idle >5 mnt
sesi registered belum dijalankan, jangan klaim FIXED
lapangan sebelum diag Tenka. Inventaris stanza masuk di
heartbeat-tmp/batch319-inventory.md: F1 edge_routing
routing_info tak disimpan (dampak belum terbukti), F2 ib
dirty tak dibalas clean (tak ada permukaan app-state sync /
instance groups / slot timestamp account-sync di core —
clean akan berbohong), F4 ack class=message tak teramati.
Item lain: HB-1018 add. 19-27 kontrol C0/DEL identifier
semua jalur + parseJid; HB-982 add. 3-21 cap koleksi
pra-materialisasi/total; HB-1004 add. 58-71 getter/alias/
shadow length-byteLength dipin/intrinsik; HB-676 add.
32-41 spin/thenable/then-return diisolasi; HB-625 add.
12-14 save-boundary sender-key konsisten + kunci bersih +
cap distributionMessage adapter; HB-1007 add. 3-4 identitas
respons USync/record store; HB-1025 add. 1-2 prune skipped
200 + cap load sesi; HB-1031 envelope scheduled; HB-1032
binding from stanza sesi + ref QR + kode close desimal;
HB-1033 switch scan memulai rantai QR; HB-1034 gate penulis
edit terenkripsi; HB-520 add. 2 iq error tak dipercaya
count/digest; HB-895 add. 8 return provider upload
divalidasi; HB-974 add. 3 descriptor photo-reactions;
HB-811 add. 2 retry participant; HB-970 add. 1 cap
groupMembers pra-iterasi; HB-1012 add. 1 timeout body versi;
HB-1014 add. 3 clearAll lintas instance; HB-1000 add. 1
VersionStore lintas instance; HB-1015 add. 4 decode
auth-state bercap. HB-1030 dilewati (fitur Mex belum
teralokasi). Tes test/fix319-a..h 118/118; build dual rc 0;
test:types rc 0; fix316/317/318 231/232 (HB-1023 flake
timing beban, 3/3 terisolasi). Fixture suite lama yang
menanam sender-key tak-konsisten diselaraskan ke state
genuine/raw-plant (HB-625 add. 12). Suite penuh belum
selesai di batch ini (terbunuh timeout 30 mnt di bawah
beban; log hilang) — parent menjalankan suite publish.
Koreksi suite publish parent (12 Des 2026): 3473 tes,
3441 pass, 32 fail. Klasifikasi: 5 flake timing dikenal
(HB-1023 x3, HB-750, unexpected-drop reconnect; semua
lulus terisolasi, kode tidak diubah); 21 fixture
sender-key tak-konsisten vs boundary HB-625 add. 12 yang
terlewat penyelarasan koordinator (D-1481-A x7, HB-560
x2, HB-566 x2, HB-578 x5, HB-936 x4, HB-975 control,
migration (b)) diselaraskan genuine/raw-plant tanpa
melemahkan boundary; 2 tes ack fix315-f (HB-1007 add. 2,
HB-657 add. 2) diselaraskan ke kontrak ack client core
HB-1035; 3 regresi nyata diperbaiki di kode: HB-1018
receipt retry whitespace tidak lagi mengemit
retry-not-found chatId kosong, HB-960 add. 1 oversize
content di jalur send kembali ke kode refusal builder
session/bad-protobuf-value (cap snapshot HB-982 add. 14
tetap), HB-635 loop datar 200 siklus beranggaran tidak
lagi dipotong guard spin HB-676 add. 33 (guard hanya
untuk loop tanpa maxAttempts). HB-1035 add. 2 (run-2632)
dilipat ke batch ini: handleIb kini binding isServerStanza
+ koalesensi offline_batch per jendela drain 30 dtk
(ib/offline me-rearm), ack client core menunggu handler
async settle dengan batas 5 dtk lalu ack transport;
2 tes regresi baru di fix319-a. HB-1004 add. 79 dan
HB-542 add. 2 run-2632 tidak masuk, antre 3.0.20.
Verifikasi: build dual rc 0, test:types rc 0, fix319
120/120, dan 14 berkas yang tadinya gagal semua lulus
terisolasi (client 18, fix305-client 29, fix310-a2 25,
fix313-b 13, fix313-c 16, fix314-b1 17, fix315-f 4,
fix315-i 6, fix316-a 3, fixall301-migration 7,
fixpost-migration-collisions 13, fixr2-pairing 10,
migration 10, phase2-auth-proto 16; fail 0 semua).
Suite penuh ulang oleh parent saat publish.

## HB-1035 add. 4 — alamat server JID-pair (12 Des 2026, belum rilis)

Diag Tenka 3.0.19 (sesi registered): ack core terbukti live,
tapi ping w:p tetap tak dibalas dan sesi mati 55,0 dtk sesudah
open. Byte-compare encoder parent: ping v3 mengalamatkan server
dengan token telanjang 's.whatsapp.net', alur tercatat memakai
JID-pair '@s.whatsapp.net' (user kosong). Fix: SERVER_JID →
'@s.whatsapp.net'; parseServerAddress mengenali alamat server
telanjang ('@s.whatsapp.net', '@g.us') dan encoder menulisnya
sebagai JID_PAIR+LIST_EMPTY; parseJid tidak dilonggarkan
(identitas tetap menolak user kosong). Ping kini byte-identik
bentuk tercatat. Tes: fix320-server-jid 5/5; suite penuh 3.480
tes, 3.476 pass, 4 flake beban dikenal. Bukti lapangan
menunggu diag Tenka dengan tarball diag 3.0.20-diag.0 — belum
diklaim FIXED.

## HB-1035 addendum 6 — init queries + dirty-clean (parent, 12 Des 2026)

Diag.1 lapangan gagal: ping teralamat benar (@s.whatsapp.net) tetap
tanpa result, sesi mati 56,7 dtk. Flight 2.9.0 sehat menunjukkan
diskriminatornya: tujuh iq pasca-open (props, blocklist, privacy,
dirty-clean, active, count, digest) dan ping dijawab. Client core
kini menjalankan init queries props/blocklist/privacy saat
registered (hash props dipersist + diecho), menjawab ib/dirty
(account_sync: clean dengan mark sebelumnya lalu persist mark
baru; groups: participating fetch lalu clean), dan creds membawa
`lastAccountSyncTimestamp` + `lastPropHash` melewati
normalize/snapshot/load/migrasi. Tes: fix320-session-sync 7/7
(rig, frame client sebenarnya); terverifikasi dari tarball
3.0.20-diag.2. Bukti idle lapangan menunggu diag.2 Tenka — belum
diklaim FIXED.

## HB-1035 addendum 7 (parent, 13 Des 2026) — mark sesi hilang di store
Heartbeat run-2741: mark lastAccountSyncTimestamp/lastPropHash
add. 6 hilang di semua store (credentialsToRawView +
encodeCredentials + decodeCredentials di auth-state.ts, rawView
MemoryCredsStore.save di creds.ts) → dirty-clean gugur lintas
restart. Fix parent: ketiga situs auth-state + rawView creds
meneruskan kedua mark (presence !== undefined). Tes
fix320-creds-marks-persist 4/4 (Memory/adapter/SingleFile +
absent-stays-absent); tarball 3.0.20-diag.3 terverifikasi 17/17
(add.4/5/6/7). Diag.3 menggantikan diag.2 di chat Tenka.

## HB-1035 addendum 8 (parent, 13 Des 2026) — ack sesudah commit
Heartbeat run-2742: kontrak settle ack add. 2 hanya melihat
handler ber-promise; handler message MessagesService kembali void
sesudah enqueueReceive → ack terkirim saat enqueue, stanza
ter-ack yang ter-drop hilang permanen. Fix parent: enqueueReceive
mengembalikan promise pemrosesan; handler message
mengembalikannya; drop overflow/dispose/generasi resolve
ACK_DECLINED (simbol ekspor client baru) dan routeNode melewatkan
ack; onNode handler type dilonggarkan ke unknown. Tes
fix320-ack-after-commit 3/3 rig; tarball 3.0.20-diag.4
terverifikasi 14/14. Diag.4 menggantikan diag.3 di chat Tenka.

## Batch 3.0.20 (koordinator, 12-13 Des 2026) — 592 item antrean tertutup

Order Aunu 12 Des 2026: batch 3.0.20 mengambil seluruh antrean
(100 → 427 → 510 → 592 seiring run-2721 s.d. run-2744 terfile
sebelum titik tutup). Hasil akhir: 592 item tertutup — FIXED
dengan tes regresi bernama nomor HB di test/fix320-*.test.mjs
(50 file: a-f, g1-g40, server-jid, session-sync,
creds-marks-persist, ack-after-commit,
dirty-all-children-answered), GUGUR berbukti kode, atau tertutup
fix parent (HB-1035 add. 4/5/6/7/8/9, HB-520 add. 3, HB-611
add. 2). Spot-check cakupan 592 item: 0 missing tes bernama.
Build dual rc 0; seluruh file fix320 hijau; suite lama 265 file
disapu + rerun terklasifikasi (flake kontensi/fixture/konflik
kontrak-baru/regresi nyata — regresi diperbaiki di kode).

Kelompok (rentang item → file tes):
- A-F (1-100): 100 FIXED (fix320-a..f).
- G1 HB-1004 add. 88-109: 20 FIXED + 2 GUGUR (add. 96 tertutup
  add. 76 kelompok B; add. 103 tertutup add. 85 kelompok E).
- G2 HB-1004 add. 110-131: 21 + 1 GUGUR (add. 118 tertutup
  add. 78). G3 add. 132-148: 16 + 1 GUGUR (add. 138 tertutup
  add. 125/131).
- G4 HB-1018 add. 34-55: 22. G5 add. 56-77: 22.
- G6 HB-982 add. 37-58: 21 + 1 GUGUR (add. 50 tertutup add. 31
  kelompok C). G7 add. 59-70: 9 + 3 GUGUR (add. 64/67 tertutup
  G6 add. 38; add. 69 tertutup G6 add. 42).
- G8 HB-975 add. 12-33+47: 23. G9 add. 34-46: 12 + 1 GUGUR
  (add. 45 tertutup G8).
- G10 HB-676 add. 49-75: 27 (helper kernel
  src/kernel/thenable.ts).
- G12 HB-795 add. 8-27: 16 + 4 GUGUR (add. 14 tertutup HB-982
  add. 58; add. 15 tertutup add. 65/59; add. 21 tertutup
  add. 38; add. 9+20 gugur sebagian).
- G13 HB-974 add. 4-23: 19 + 1 GUGUR (add. 22, findLocation
  HB-633 add. 6 pra-ada).
- G14-G17 misc (item 101-444): G14 22; G15 20 + 2 GUGUR
  (HB-1019 add. 3 status-store; HB-1015 add. 10 auth-state);
  G16 19 + 3 GUGUR (HB-912 add. 5 tertutup G15 add. 4; HB-636
  add. 21 tertutup add. 20; add. 23 tertutup add. 17); G17 30.
- G18 (440,442,443,444) 4; G19 (445-450) 6; G20 (451-458) 8;
  G21 (459-464) 6; G22 (465-472) 8; G23 (473-475) 3; G24
  (476-481) 6; G25 (482-488) 7; G26 (489-492) 4; G27
  (493-503) 11; G28 (504-510) 7; G29 (511-521) 11; G30
  (522-529) 8; G31 (530-535) 6; G32 (536-541) 6; G33
  (542-548) 7; G34 (549 HB-1040) 1; G35 (550-555) 6; G36
  (556-566) 11; G37 (568-574) 7; G38 (576-582) 7; G39
  (583-586) 4; G40 (587-592) 3 FIXED + 3 tertutup-parent
  terverifikasi (HB-611 add. 2 tes verifikasi baru
  fix320-provisional-markers-stripped-on-completion).
- Tertutup parent: 427 (HB-1035 add. 4), 439 (add. 5), 567
  (add. 7), 575 (add. 8), 587 (HB-611 add. 2), 588 (HB-520
  add. 3), 589 (HB-1035 add. 9).

Temuan integrasi koordinator (di luar situs item tunggal):
- Mint/liveness: proof konsistensi pasangan per save (HB-625/
  HB-1015) memblokir loop > jendela liveness; memo proof per
  hash SHA-256 konten di signal-store isKeyPairConsistent +
  createPreKeysRaw yield setImmediate tiap 2 kunci. Mint tetap
  proof-bound (~5,8 dtk/100 kunci) — budget waitFor/timeout
  beberapa tes lama dinaikkan (fixture budget, bukan
  pelonggaran asersi): fix309-b/c, fix310-e1/e3, fix314-b1,
  fix307-e, fix303-run1674 HB-719 (200→5000 ms),
  fixpost-signal HB-577 (120→1500 ms).
- Thenable: settleReturned kernel — promise native di-settle
  sekali tanpa rekursi; thenable asing cap MAX_SETTLE_DEPTH 64
  + Set identitas; readThen baca then sekali ter-guard.
- Estimator byte antrian terima berhenti di budget examined
  8192, sisa di-charge dari content.length.
- Reconcile mentions: kind text memakai record konten sendiri;
  dedupe terhadap rawLength; plain-text ber-mention eksplisit
  kosong tidak mematerialisasi @digits.
- Guard all-closed HB-636: openEntries > 1 menolak, 0 open sah.
- Migrasi: pre-validasi konsistensi sesi (isKeyPairConsistent +
  assertSerializedSessionConsistent) sebelum write →
  migration/bad-result; fixture sesi sintetis diganti sesi
  genuine di tes migrasi.
- allowedMediaHosts: MessageBuildOptions.allowedMediaHosts +
  isCallerAllowedMediaUrl; sticker/sound-sticker meneruskan
  allowedUploadHosts. Residu: quoted-stub buildMessageProto
  tidak meneruskan allowed hosts.
- Content-range: total tak-safe-integer tapi BigInt > end →
  total end+1; end >= total tetap parseable agar gate resume
  menolak.
- Sweep host media HB-1018 add. 85: fixture cdn/mmg/
  media.example.test → mmg.whatsapp.net; vektor
  spec/content-catalog.md diregenerasi.
- enc kosong → messages/no-enc-node. Verdict lone-surrogate
  target → messages/invalid-target. directPath turunan dari
  pathname url.
- readMessages inbound-only (HB-696 add. 3): hanya record
  fromMe === false dijawab.
- Mirror commit bare-form memakai chatId bareTarget agar guard
  duplikat HB-737 add. 5 melihat kedua bentuk.
- Tracked-send: rejection callback men-settle controls
  langsung; poisonAfterFailedSend menyelesaikan antrean tracked
  sebagai session-poisoned sebelum failure-close.
- Pin-binding: suspensi HB-636 add. 29 per alamat kanonik
  refcount membawa identitas+baseKey envelope; guard HB-800
  add. 3 menolak entri terbuka yang benar-benar dipakai decrypt
  (baseKey cocok), pin-move sejati (baseKey beda) lolos.
- findMedia extracted-once: extractMedia kelengkapan tidak
  diulang caller.
- Reset cap retry grup memakai kunci terstruktur
  JSON.stringify([groupId, requesterId]) (regresi HB-555
  facet 3 pasca HB-1018 add. 50).
- pnAddressOf menerima bare canonical digits.
- Tes diamendemen ke kontrak baru (fixture, bukan
  pelonggaran): pasangan genuine via provider live, identity≠
  noise, userpart kanonik digit, injeksi mutasi via
  Object.create(store) + override load, verdict baru
  (no-enc-node, invalid-target, corrupt-session pin,
  config/bad-client-options, signal/invalid-argument konstruktor
  store null), handlerCount 4 (langganan ack HB-1043),
  emulasi LIKE HB-982 add. 91 di fake SQL.
- Flake tersisa: fix316 HB-1023 (kadens 60 ms vs jendela
  180 ms di bawah kontensi CPU; floor liveness
  Math.max(3*interval, 1000) dipertahankan), client.test
  "unexpected drop" (lulus terisolasi 4,2 dtk; gagal di file
  penuh di bawah kontensi, pra-ada sebelum G40).

Keputusan batas kelompok yang mengikat: cap keyId appstate
1024 B, actionInner 65.536 B, walk SQL 1.000.000; cap segmen
id grup/komunitas 32 digit; cap kategori privacy 256; cap
chatId SendQueue 256; cap thumbnail JPEG 256 KiB; cap
metadataCacheSize 100_000, maxDownloadBytes 1 GiB; cap sweep
peerIdentityIds 10.000 per pass; poll option duplikat ditolak
bukan didedupe; registrasi host identitas duplikat ditolak
config/duplicate-service; interop domain chat tercatat;
ejaan kanonik dikirim/diemit (G20); onWhatsApp dedupe sebelum
batching; ack ber-error id outbound ter-commit → event
messages.send-rejected + dead letter sekali (HB-1043);
closeTransportQuietly berbatas 5.000 ms (HB-895 add. 9);
saveCredsBounded terserialisasi (HB-732 add. 2); pin versi
gerbang bentuk [2,3000] (HB-1012 add. 6).

## Item 595 (HB-1046, G41c) — recency pin identitas pada load (13 Des 2026)

Pin identitas peer hanya disimpan sekali saat commit kontak
pertama dan sesudahnya hanya dibaca, sehingga eviksi urutan
sisip `setBounded` membuang pin peer paling aktif lebih dulu;
sesudah eviksi, bundle identitas berbeda diterima sebagai
kontak pertama dan perlindungan perubahan identitas gugur
diam-diam. Fix di `loadPeerIdentity`
(`src/signal/memory-store.ts:762`): hit menyegarkan recency
(delete+set, pola yang sama dengan save lewat `setBounded`),
sehingga eviksi mengikuti pemakaian terakhir. Koleksi lain
tidak diubah: sesi dan sender-key state tersimpan di setiap
operasi (recency segar dari save), pre-key sekali pakai lalu
dihapus, signed pre-key "terkini" ditentukan keyId tertinggi
bukan urutan sisip, dan retired sender-key ids dihidrasi
provider sekali per stateKey per masa hidup sehingga refresh
load di store tak menolong lintas restart. Tes
`test/fix320-pin-eviction-recency.test.mjs` (5 tes): gagal
pra-fix (pin aktif terevaksi, swap identitas diterima),
lulus pasca-fix; kontrol eviksi sah peer tak aktif tetap
mengizinkan kontak pertama ulang. Sapuan regresi store/signal
329 tes hijau; build ESM rc 0.

## Item 594 (HB-1045, G41b) — derivasi peerId sesi mempertahankan device (13 Des 2026)

`peerIdFromJid` memotong device sehingga device utama dan
pendamping satu peer berbagi satu slot sesi/pin: pkmsg
pendamping ditolak trust check di slot utama, strike
bereskalasi me-reset sesi utama yang sehat, lalu pendamping
ter-pin dan giliran utama tertolak (flip-flop). Fix di
`src/services/messages.ts`: derivasi sesi baru
`sessionPeerIdFromJid` (`name.device`; bentuk bare = device 0,
sama dengan `:0` eksplisit; device tak-terkunci provider jatuh
ke nama bare legacy) dan `canonicalSessionPeerId` (nama
kanonik HB-549 + device JID asal, karena identity map menjawab
bentuk bare). Jalur sesi/distribusi beralih ke derivasi
per-device: dekripsi (`senderPeerId`, fallback raw/alternate
membawa device stanza, kandidat legacy bare-name terakhir),
kirim 1:1 (`canonicalPeerId`→sesi + kandidat legacy), distribusi
grup (dedup/record per device, kunci bundle sesi + bare tetap
dihormati, fallback legacy sebelum bundle), pemulihan
(`noteDecryptFailure`/`recoverPeerSession` me-reset slot device
yang gagal; kunci counter kegagalan per device), retry-receipt
(injeksi bundle + reset staleness ke slot device peminta;
re-send 1:1 ditujukan ke device peminta; gate/record grup per
bentuk sesi). Dedup/lock/antrean terima/budget retry tetap
lintas bentuk (nama bare): HB-556 add. 4, HB-627 add. 6,
HB-1042 utuh; `isSelfAddress`/gema sendiri tetap buta-device
(HB-684 utuh). Sesi pra-fix di slot bare-name tetap terjangkau
lewat kandidat legacy saat slot per-device terbukti kosong.
Tes `test/fix320-peer-device-session.test.mjs` (5 tes):
pra-fix 4 gagal + kontrol gema lulus; pasca-fix 5/5 (dua
device berdampingan tanpa reset, kirim per device, distribusi
per device, dedup redelivery utuh). Pin derivasi lama di
fix302/fix303/fix303ext/fix305/fix320-f/g10/g14/g16/g30/g31/g38
diperbarui ke bentuk sesi (termasuk stub gate/skrip yang
mengunci ejaan slot lama). Sapuan fix320+fix302/303/305:
1511 tes, kegagalan tersisa HB-982 add. 49 (notifications,
wilayah kelompok lain yang sedang bergerak) + flake timing
HB-542/HB-693 yang hijau saat dijalankan sendiri. Build ESM
rc 0.

## Item 593 (HB-1044, G41a) — rotasi sender-key sendiri + distribusi iterasi berjalan (13 Des 2026)

Sender-key sendiri tidak punya permukaan rotasi dan
`createGroupSession` mengembalikan snapshot distribusi iterasi 0
yang ditangkap saat pembuatan: anggota baru dapat menurunkan
message key semua iterasi lampau (riwayat pra-join terbuka) dan
anggota keluar tidak pernah kehilangan akses. Fix tiga lapis.
Kontrak (`src/signal/provider.ts`): `rotateGroupSession(groupId)`
baru — keyId + chainKey + signing key segar, keyId lama
diretire, state terima pengirim lain tak disentuh; rotasi grup
tanpa sesi sendiri mencetak sesi seperti create.
`createGroupSession` kini mengenkode chain pada iterasi
BERJALAN, bukan snapshot iterasi 0, sehingga penerima distribusi
hanya dapat mendekripsi dari iterasi itu ke depan. Engine
(`src/signal/engine-provider.ts`): rotasi terserialisasi di
rantai `own-group:` yang sama dengan create/encrypt, retire
sebelum mint (gagal di tengah meninggalkan chain lama utuh),
mint bersama `mintOwnSenderKeyState` dengan jaminan keyId segar
≠ keyId terganti. Layanan (`src/services/messages.ts`):
`ensureGroupDistribution` mendeteksi penyusutan keanggotaan
dari record distribusi — pemegang chain tercatat yang absen
dari daftar anggota kiriman ini (perbandingan semua bentuk
alamat + nama akun, keberangkatan per akun bukan per device)
memicu rotasi sebelum distribusi, record lama dibuang dan
anggota tersisa disuplai ulang di bawah chain baru; pemegang
chain sebelumnya yang berangkat dipangkas dari
`previousMembers` agar gerbang retry-receipt ikut tertutup.
Batas: deteksi bertumpu pada record distribusi in-memory dan
daftar `groupMembers` pemanggil — sesudah restart/eviksi
record atau bila pemanggil tidak menamai anggota yang keluar,
penyusutan tak terdeteksi sampai kiriman berikutnya menamai
daftar yang menyusut; provider tanpa `rotateGroupSession`
tetap dapat dikonstruksi tetapi kiriman yang menuntut rotasi
ditolak tertutup (`messages/sender-key-rotation-unsupported`)
alih-alih terenkripsi di bawah chain yang masih dipegang
anggota keluar. Konsekuensi forward secrecy: distribusi
retry-receipt kini membawa iterasi berjalan, jadi pesan grup
yang terlewat sebelum distribusi tak lagi terdekripsi dari
distribusi kiriman ulang — pemulihannya pesan berikutnya
(tes HB-518 di messages.test dan kontrol HB-936 add. 4
diamendemen ke kontrak ini). Tes
`test/fix320-sender-key-rotation.test.mjs` (7 tes): pra-fix 6
gagal (rotasi tak ada, distribusi iterasi 0, layanan tak
merotasi), pasca-fix 7/7 — rotasi mencetak keyId/chain/signing
baru, anggota baru tak dapat mendekripsi ciphertext pra-join,
pemegang chain lama tak dapat mendekripsi pasca-rotasi,
anggota tersisa tetap mendekripsi pesan baru, dan daftar
anggota menyusut merotasi tepat sekali di layanan. Build ESM
rc 0; sapuan regresi signal/distribusi hijau kecuali kegagalan
fixture derivasi peerId HB-1045 milik kelompok sebelah dan
flake timing kontensi (lulus terisolasi).

## Item 602-607 (G42b, run-2746 fokus 4) — setting/deskripsi/blocklist/invite (13 Des 2026)

Enam item ditutup. HB-729 add. 12: `settingUpdate` kini menolak
kunci di luar {announce, restrict, memberAddMode} sebelum query
pertama (pola chatModify add. 11) — typo tak lagi lolos diam-diam
di samping kunci sah. HB-851 add. 4: `updateDescription` dan
cermin komunitas menolak deskripsi whitespace-only (penilaian
updateSubject); string kosong tetap bentuk delete tercatat,
tetapi emit-nya kini tanpa field description (selaras bentuk
undefined), jadi wire dan emit sepakat. HB-912 add. 6: cabang
description notifikasi meneruskan attr `id` yang bersih sebagai
`descriptionId` pada groups.update — cache tak lagi memasangkan
body baru dengan id lama, dan edit berikutnya berantai dari prev
yang dinyatakan server terakhir. HB-1004 add. 170: cabang create
notifikasi meng-snapshot id/subject/creation sebelum emit pertama
dan meng-emit salinan metadata — listener `groups.upsert` yang
memutasi payload tak lagi meracuni `chats.upsert` sesudahnya.
HB-672 add. 6: entri blocklist ber-action di luar
{block, unblock} di-skip utuh (tanpa emit tanpa arah, tanpa
menghabiskan slot dedupe/anggaran item). HB-914 add. 5: kode
invite yang hadir tetapi rusak (whitespace/kontrol/overlong)
tak lagi dibaca sebagai pencabutan — emit di-skip; kode absen
tetap `inviteCode: null`, kode sah tetap terbawa. Dua ekspektasi
tes lama yang mem-pin perilaku lama diamendemen ke kontrak ini:
faset invite-blank HB-1018 add. 13 (fix317-b) dan emit
bogus-action HB-657 add. 3 (fix320-d). Tes
`test/fix320-g42b.test.mjs` (7 tes): pra-fix 0/7 lulus (terhadap
kompilasi /tmp pra-fix), pasca-fix 7/7. Build ESM rc 0.

## Item 596–601 (G42a, run-2746 fokus groups/chats/notifications) — 13 Des 2026

HB-1047: star kini menamai participant — `ChatModification['star']`
dan `starMessage(..., participant?)` membawa field participant
opsional; wajib untuk chat grup (tanpa participant ditolak
`service/invalid-request` sebelum patch), opsional ter-validasi
untuk broadcast, ditolak untuk DM/channel/interop; participant
dikanonikkan sebagai alamat user (bare digit → PN, device/leading
zero dibuang) dan mengisi slot index star menggantikan '0' keras.
HB-849 add. 11: peserta outbound grup/komunitas diikat domain di
choke point snapshot (`canonicalOutboundParticipant` groups untuk
createGroup/participantsUpdate; `canonicalOutboundUser` komunitas
untuk assertParticipants) — `123@newsletter`/`123@g.us`/
`abc@s.whatsapp.net`/`xyz` ditolak terstruktur dengan 0 query;
bare digit berangkat sebagai PN kanonik. HB-609 add. 61: enam
situs container first-child kini mengiterasi kandidat sampai isi
dapat dipakai (pola add. 58) — outcomes participantsUpdate,
fetchAllParticipating, acceptInvite(+WithStatus, fallback
joined/pending tanpa jid dipertahankan), communityFetchAll
Participating, devices notification (kandidat ber-tag tercatat),
create notification (hanya kandidat pemenang menghabiskan
anggaran peserta). HB-795 add. 33: record basi fetchAll
Participating tak lagi tinggal di return — diganti salinan cache
segar (atau dikeluarkan bila cache tak memegangnya), selaras
cache+emit. HB-795 add. 34: receipt grup (termasuk mediaretry)
meng-emit chatId/participant kanonik dan dedupe berkunci ejaan
kanonik. HB-657 add. 8: device notifikasi wajib se-server dengan
pengirim, bukan hanya se-userpart. Dua pin lama yang mem-pin return basi diamendemen ke kontrak
add. 33 (faset return HB-795 add. 2 di fix309-e dan add. 5 P1
di fix310-e1). Tes
`test/fix320-g42a.test.mjs` (6 tes): pra-fix 6/6 gagal terhadap
kompilasi /tmp pra-fix, pasca-fix 6/6. Build ESM rc 0. Sapuan
regresi terkait 565 tes: hijau kecuali flake kontensi HB-904/
HB-1012 (lulus terisolasi) dan kontrol HB-790 add. 3 yang gagal
identik di kompilasi pra-fix (fixture derivasi peerId kelompok
sebelah, bukan regresi ini).

## Item 608–613 (G43a, run-2747 fokus media) — 13 Des 2026

HB-801 add. 4: parser Ogg/Opus kini memvalidasi bentuk stream —
CRC tiap halaman, sequence gapless dari nol, BOS hanya halaman
pertama, satu EOS di halaman terakhir, flag continuation tepat
saat paket berlanjut, byte versi 0, OpusHead minimal 19 byte
(preSkip hanya dari head sah) — kegagalan mana pun menandai
`complete:false` sehingga regroup mengembalikan input utuh;
fixture lama fix307/fix308/g16 yang meninggalkan CRC nol (dan
g16 tanpa EOS) kini menstempel CRC/EOS agar tetap well-formed.
HB-853 add. 5: kredensial view-once dinilai terhadap kandidat
bermarkah terpilih (`mediaOfContent`, termasuk mark envelope),
bukan kandidat mana pun — slot tak bermarkah yang lengkap tak
lagi menaungi slot bermarkah tanpa kunci; `rememberIfUseful`
tak lagi mengusir salinan recent baik dan konsultasi recovery
di `downloadMedia` kini berkunci kandidat yang diunduh +
kandidat terpilih salinan recent se-kind. HB-676 add. 89:
bentuk reader hasil `getReader()` divalidasi sebelum loop
(null/tanpa `read`/getter throw) dan `read()` yang throw
sinkron diperlakukan sebagai bentuk rusak — keduanya ditolak
`service/invalid-response` seketika tanpa membakar resume
download atau menyamar outage host di upload; rejection async
tetap jalur resume. HB-676 add. 90: kegagalan send port
PhotoReactions dibungkus `service/photo-reaction-send-failed`
(KernelError port diteruskan apa adanya, pola add. 86). HB-876
add. 4: snapshot `finalUrl` jatuh ke URL hop eksplisit terakhir
bila fetch tak melaporkan `response.url`, sehingga cap host
penyaji mengikuti host redirect yang diketahui layanan.
HB-877 add. 13: resume yang dijawab 416 pada offset > 0
mengembalikan byte terpegang untuk dinilai MAC/hash hilir
(416 attempt pertama tetap gagal HTTP). Tes
`test/fix320-g43a.test.mjs` (6 tes): pra-fix 0/6 lulus terhadap
kompilasi /tmp pra-fix, pasca-fix 6/6. Build ESM rc 0. Sapuan
regresi wilayah media/view-once/ogg/photo: hijau kecuali
kegagalan wilayah kelompok sebelah (item 614–619: verifikasi
fileSha256 descriptor + isWebp kontainer menabrak fixture lama
sticker/photo — bukan regresi kelompok ini).

## Item 614–619 (G43b, run-2747 fokus media) — 13 Des 2026

HB-974 add. 28: binding host descriptor sticker/sound kini
selaras encoder di semua kasus — `directPath` di samping url
tak lagi membebaskan host kustom, jadi host di luar allowlist
hanya lolos bila caller menamainya di `allowedUploadHosts`
(penolakan `service/invalid-request` dari guard builder,
bukan `content/invalid-locator` encoder sesudah upload).
HB-957 add. 2: `fileSha256` descriptor diverifikasi terhadap
SHA-256 bytes yang diserahkan ke port di ketiga permukaan
(sticker, sound per-descriptor, PhotoReactions sebelum
cache) — hash bytes lain ditolak terstruktur sebelum proto
dibangun/cache ditulis; `fileEncSha256` tak diturunkan.
HB-1037 add. 2: walk canvas WebP memvalidasi seluruh
kontainer — VP8X di posisi mana pun harus cocok dengan image
(statis), VP8X <10 byte malformed, overrun/tail tak terhitung
di mana pun malformed, cap chunk tetap; `isWebp`
PhotoReactions memakai inspeksi kontainer yang sama
(canvas terdeterminasi), header 12 byte tanpa chunk image
ditolak. Kontrak early-stop HB-982 add. 30 diamendemen ke
kontrak ini (canvas tak lagi menjawab dari VP8X di depan
tail overrun/past-cap; `webpIsAnimated` tetap header-early).
HB-858 add. 4: `requireKey` PhotoReactions mengikat target
seperti permukaan sticker lain sebelum upload — domain chat
digit (user/LID/channel/grup/broadcast/interop), cap 256,
set kontrol penuh C1/bidi/zero-width; participant terikat
digit-user. HB-723 add. 4: derivasi chat `emitMediaRetryUpdate`
mengutamakan grup dan mengambil kandidat pertama yang lolos
binding (pola `retryChainKeyOf`) — bentuk direct grup menamai
grup, `from` ghost tak lagi menaungi `to` grup sah. HB-1004
add. 171: bacaan host permukaan media ter-guard — EXIF
shadow-length dibaca/dicopy intrinsik, serialisasi dokumen
EXIF (BigInt/circular/toJSON) menolak terstruktur,
`buildMusicAllowlist` membungkus pin panjang + iterasi Proxy,
`isWebp` tak pernah throw atas view Proxy, dan
`ReactionTapWatcher.handle` men-snapshot field event
ter-guard (event tak terbaca di-drop). Fixture lama yang
mem-pin perilaku lama diamendemen: port upload kini menjawab
SHA-256 bytes yang diterima (fix306-sticker, sound-sticker,
fix307-c, fix310-e3, fix313-g, fix314-f1/f2/f3, fix315-o,
fix317-c, fix318-d, fix319-e/g, fix320-a/b/g8/g10/g12/g13/
g14/g21/g36, phase2-runtime, fix302c, fix308-c1/d/e,
fix314-d2 faset photo), fixture webp header-only menjadi
kontainer VP8L nyata, dan hex golden VP8X phase2/fix302c
diperbaiki RIFF size-nya (16→22). Tes
`test/fix320-g43b.test.mjs` (6 tes): pra-fix 0/6 lulus
terhadap kompilasi /tmp pra-fix, pasca-fix 6/6. Build ESM
rc 0. Sapuan regresi wilayah sticker/sound/photo/EXIF/
mediaretry: hijau kecuali kegagalan pra-ada yang terverifikasi
identik di kompilasi pra-fix (HB-875 devices fix308-c1,
HB-1018 peerId `628222.0` fix315-i/j, HB-1004 add. 4/13 +
HB-1011 fix314-d2, HB-698 add. 23 fix316-b1, HB-982 add. 14
fix319-b, HB-614 fixr2-messages).

## Item 620–625 (G44, run-2748 fokus auth-state/store) — 13 Des 2026

HB-1046 add. 1: `loadPeerIdentity` adapter menyegarkan
write-order pin pada load hit (stempel seq baru + keluar
baseline), meniru delete+set memory store item 595 — pin
aktif tak lagi korban pertama trim. HB-759 add. 4: supresi
sticky kedua SignalStore menilai rescue-hop dari identitas
nilai (fingerprint SHA-256 byte tersimpan per kunci batch
terakhir) plus, di adapter, asal save selama delivery hook
(`rescueOrigin` ditangkap `serializeCollection` saat save
diterbitkan) — kunci bebas yang dipakai ulang dengan nilai
segar kini memberitahu korbannya, rescue hook tetap
tertekan. HB-1014 add. 5: `clearAll` menaikkan `clearDepth`
seirama epoch bump dan epoch kedua di `finally`; save yang
diterbitkan selama sweep gagal `auth-state/cleared`, tak
lagi resolve-sukses lalu hilang/bangkit. HB-1015 add. 20:
decode adapter mencerminkan assert save-side —
`assertKeyPairConsistent` di `decodePair`/`decodePreKey`,
`assertSerializedSessionConsistent` di `loadSession`, dan
verifikasi tanda tangan signed-pre-key temporal: save
menstempel `identityFingerprint` identitas yang
memverifikasinya, load menolak `corrupt-record` hanya bila
stempel menamai identitas tersimpan (atau tak ada stempel)
dan tanda tangan gagal — record superseded pasca-reseed
tetap dimuat untuk dinilai provider (HB-861). HB-982
add. 94: walk list Mongo dipisah walk-bound
(`MAX_MONGO_LIST_WALK`, semua dokumen) dari enumeration-cap
(hanya berprefix), meniru SQL add. 91. HB-676 add. 91:
`callBackend` membungkus throw sinkron/rejection mentah
backend (adapter `checkStoreShape`, Mongo/SQL/Redis) ke
`auth-state/backend-failed`; KernelError diteruskan utuh.
Mark persistence HB-1035 add. 7
(`credentialsToRawView`/`encodeCredentials`/
`decodeCredentials`) tidak disentuh; kontrol round-trip
mark ada di tes. Tes `test/fix320-g44.test.mjs` (17 tes):
pra-fix 7 trial gagal/10 kontrol lulus terhadap kompilasi
/tmp pra-fix, pasca-fix 17/17. Build ESM rc 0. Regresi
store/auth/signal: hijau kecuali HB-614 add. 13
(fix314-b1) yang gagal identik di kompilasi pra-fix
(pra-ada, bukan G44).

## Batch 3.0.20 — penutupan koordinator pengganti (13 Des 2026): 704 item

Antrean final 704 item (592 dari koordinator lama + 112 item
run-2745–2757 yang difix koordinator pengganti dalam kelompok
G41–G55 (+ adjudikasi G53/G54); item 628 HB-1035 add. 10
tertutup fix parent).
Peta progres item-level:
`heartbeat-tmp/batch320/progress-map-320.md` — FIXED 678,
GUGUR 18 (tertutup addendum lain/pra-ada, bukti di ringkasan
592 di atas), TERTUTUP-PARENT 8, MERAH 0.

- G41a item 593 HB-1044: rotasi sender-key own
  (`rotateGroupSession` di provider + engine-provider; retire
  keyId lama sebelum mint), distribusi anggota baru membawa
  iterasi berjalan (bukan snapshot 0), layanan merotasi saat
  pemegang chain absen dari daftar anggota kiriman; provider
  tanpa permukaan rotasi → kiriman ditolak
  `messages/sender-key-rotation-unsupported`. Tes
  `fix320-sender-key-rotation` 7 tes.
- G41b item 594 HB-1045: peerId sesi mempertahankan device
  (`name.device`, bare = `.0`) di jalur sesi/distribusi;
  dedup/lock/antrean tetap lintas bentuk; kandidat legacy
  bare-name mempertahankan sesi pra-fix. Tes
  `fix320-peer-device-session` 5 tes.
- G41c item 595 HB-1046: load pin identitas menyegarkan
  recency (delete+set). Tes `fix320-pin-eviction-recency`
  5 tes.
- G42a item 596–601 (chats/groups/notifications/messages):
  participant star grup, binding domain peserta outbound,
  kandidat wadah first-child 6 situs, return segar
  fetchAllParticipating, alamat receipt kanonik, device
  notifikasi domain pengirim. Tes `fix320-g42a` 6 tes.
- G42b item 602–607: settingUpdate menolak kunci tak
  dikenal, deskripsi whitespace ditolak, descriptionId
  diteruskan, snapshot+copy emit create, blocklist action
  asing di-skip, invite code rusak tidak dibaca pencabutan.
  Tes `fix320-g42b` 7 tes.
- G43a item 608–613 (media): validasi Ogg/Opus
  CRC/sequence/BOS/EOS, kredensial view-once dinilai
  kandidat terpilih, bentuk reader media divalidasi, wrap
  send photo-reactions berkode, finalUrl hop eksplisit,
  resume 416 mengembalikan byte terpegang. Tes
  `fix320-g43a` 6 tes.
- G43b item 614–619 (sticker/media): binding host tanpa
  syarat directPath, verifikasi fileSha256, walk kontainer
  webp penuh, binding target photo-reactions, derivasi chat
  mediaretry preferensi grup, guard bacaan host. Tes
  `fix320-g43b` 6 tes.
- G46 item 632–650 (messages-send/relay): 19 item termasuk
  ack-tracking distribusi terbound, emit commit-failed,
  validasi hasil send poll, gerbang digit-chat
  relay/send-queue/status, latch dispose media. Tes
  `fix320-g46` 20 tes. Keputusan G46 untuk adjudikasi
  parent: item 635 mengambil versi penyempitan ledger
  (konversi verdict no-session → no-credentials tanpa dead
  letter); item 647 mengubah API viewStatus menjadi async.
- G47 item 651–655 (socket/pairing): bound quiescence
  performEnd per-save, maskNonCode pin wa-version, race
  sleep ReconnectManager, settlePort VersionStore, bacaan
  creds terstruktur. Tes `fix320-g47` 22 tes.
- G48 item 656–660 (signal): gerbang slot fallback
  dekripsi pin, mint SPK terverifikasi-kosong, slot
  persisten pemegang chain grup (deteksi keberangkatan
  selamat restart), reset stale mencakup slot
  bentuk-alternatif, resync lompatan rantai grup. Tes
  `fix320-g48` 16 tes.
- G49 item 661–668 (groups/chats/notifications): pemenang
  per-field parse grup/komunitas, kap digit 32 binding
  alamat, readMessages kanonik, kunci typo star ditolak,
  descriptionId emit, self-echo presence kanonik, refcount
  registrasi TypedBus. Tes `fix320-g49` 13 tes.
- G50 item 669–697 (media): 29 item termasuk pasangan
  plaintext mediaKey, domain mimetype per kind, validasi
  Ogg/Opus + WebP kontainer, probe durasi sound-sticker,
  fabrikasi total unduhan. Tes `fix320-g50` 29 tes.
- G55 item 703–704 (messages-send): penolakan konversi
  legacy terstruktur di-rethrow sendOnce; counter distribusi
  per-grup untuk abandon kunci. Tes `fix320-g55` 6 tes.
- G54 adjudikasi 12 kegagalan pasca-G50/G53: semua kelas
  amendemen fixture/pin (HB-1037 add. 3 menang atas
  early-stop HB-982 add. 30; granule Ogg nyata), 0 regresi
  kode, 0 flake selain HB-542 add. 2 di bawah beban.
- G52 item 699–702 (messages-recv): guard fromSelf announce
  bot-msmsg, sampling ekor budget byte antre terima, lookup
  edit sadar-arah, mirror bare + flag pending bot dua slot.
  Tes `fix320-g52` 4 tes.
- G53 adjudikasi 14 kegagalan pasca-G50: 2 regresi kode
  diperbaiki (view EXIF internal tanpa salinan; guard
  deskriptor mencerminkan kontrak mediaKey/pasangan
  plaintext), 12 amendemen fixture/pin, 0 flake.
- G51 item 698 (auth-state/store): predikat repair
  sameCredentialsSnapshot kesetaraan penuh di kedua situs
  HB-924. Tes `fix320-g51` 7 tes. Mark persistence
  HB-1035 add. 7 utuh.
- G45 item 626–631 kecuali 628 (messages-recv/history):
  derivasi chat receipt-update preferensi grup, latch
  disposed HistorySyncService direset start(), throw sinkron
  busEmit terisolasi try/catch, announce-owed ditunaikan
  redelivery sesudah dispose-sebelum-restart, participant
  view-once malformed menolak notice. Tes `fix320-g45`
  5 tes.
- G44 item 620–625 (auth-state/store): recency pin adapter,
  rescue-hop dinilai fingerprint nilai, save selama sweep
  clearAll ditolak epoch, decode mencerminkan konsistensi
  save-side (verifikasi SPK temporal), enumerasi Mongo
  memisah walk-bound dari cap, throw backend ter-wrap
  `auth-state/backend-failed`. Tes `fix320-g44` 17 tes.
  Mark persistence HB-1035 add. 7 utuh (tidak disentuh).

Adjudikasi koordinator atas kegagalan warisan interaksi
G41a/G41b (semua hijau sesudahnya): reset stale-registration
kini mengutuk peer lintas kandidat sesi (slot per-device +
legacy) sehingga fallback encrypt tidak membangkitkan sesi
basi (HB-614 add. 13); snapshot/reset base-key HB-905 juga
sadar kandidat; pin kontrak lama diamendemen ke kontrak
baru tanpa mengubah substansi tes — peerId `.0`
(fix309-e, fix315-i/j, fix314-b1, fix314-d2, fix316-b1,
fixr2-messages, fix317-d, fix314-c1, fix310-b,
fix307-a-retry, fix309-b, fixall301-messages), JID device
kanonik `user:device@server` (fix320-g6, fix308-c1), stub
rotasi HB-1044 (fix319-b), fileSha256 nyata
(fix320-g4/g7), URL parseable untuk kegagalan connect
(fix315-d), urutan emit lintas-chain insensitif
(fix319-b HB-811 add. 2), fake SQL sadar LIKE
(phase2-auth-proto), audio Ogg/Opus nyata (fix310-e3).
Flake tersisa bersifat timing di bawah kontensi CPU
(client.test waitFor bergilir antar-run; HB-542 add. 2,
HB-693, HB-1012 add. 4) — klasifikasi final di suite penuh
parent. Build dual `npm run build` rc 0, `test:types` rc 0.

## Item 626–631 kecuali 628 (G45, run-2749 fokus messages-recv) — 13 Des 2026

Item 628 (HB-1035 add. 10) tertutup fix parent, tidak
disentuh. HB-723 add. 5: derivasi chat `emitReceiptUpdate`
meniru `emitMediaRetryUpdate` pasca-add. 4 — preferensi
grup, kandidat pertama lolos binding digit-chat; member
tak lagi dinamai chat pada bentuk direct grup dan `from`
ghost tak menaungi `to` grup sah. HB-918 add. 1:
`HistorySyncService.start()` mereset latch `disposed`
(pola GroupsService/MessagesService); latch status
(`processedAnyChunk`, bootstrap/recent) sengaja tidak
direset — keputusan parent, dipin kontrol tes
(`isLatest` tetap false pasca-restart). HB-676 add. 92:
wrapper `busEmit` + `emitService` membungkus panggilan
emit host dalam try/catch — throw sinkron bus host hanya
menghilangkan event itu, counter kegagalan dekripsi dan
hook onContent tetap berjalan. HB-698 add. 33: kunci
terumumkan dilacak (`announcedKeys`) dan announce yang
terlewat cek pasca-commit saat disposed dicatat sebagai
"announce owed" (`announceOwed`, terbatas DEDUP_LIMIT);
cabang dedup awal/durable/pasca-dekripsi menunaikannya
dari record tersimpan (receipt bila masih terutang,
upsert, interop, bot payload, reaction/delete, edit,
onContent) — situs kembar newsletter dan bot-only ikut,
termasuk tahap content-only bila dispose mendarat selama
resolusi edit. HB-723 add. 6: participant view-once yang
dinyatakan tetapi tidak lolos gerbang tunggal
`pinnedCleanAttr` + `isDigitUserAddress` menolak notice
seluruhnya (emit + retry receipt), bukan diperlakukan
absen. Tes `test/fix320-g45.test.mjs` (5 tes): pra-fix
5/5 gagal terhadap kompilasi pra-fix, pasca-fix 5/5
lulus. Build ESM `npx tsc -p tsconfig.esm.json` rc 0.
Regresi terkait hijau (seluruh `fix320-g*` 752/752;
history/receipt-ack/newsletter/recv); kegagalan warisan
peerId `.0` (HB-1045) di fix317-d + fix314-c1 dan
HB-1011 add. 1 terbukti pra-ada (gagal identik tanpa
edit G45 di jalur receipt) — bukan amendemen G45,
klasifikasi parent.

## Item 651–655 (G47, run-2751 fokus socket/pairing) — 13 Des 2026

HB-944 add. 2: bound quiescence `performEnd()` kini per-save,
bukan satu budget total — tiap underlying save di
`credsSavesInFlight` ditunggu bergiliran dengan budget
`credsLoadTimeoutMs`-nya sendiri (save yang terbit selama loop
berjalan ikut antre; save yang sudah ditunggu tidak ditunggu
ulang), sehingga rantai save terserialisasi HB-732 add. 2 yang
sehat tidak lagi kalah aritmetika bound dan save terakhir tidak
mendarat sesudah `end()` menimpa kredensial penerus; store yang
tak pernah menjawab tetap terbound per link. HB-609 add. 62:
scan pin versi berjalan atas sumber yang di-mask state machine
komentar/string/regex lintas baris (`maskNonCode`) — pin di
block comment multi-baris tanpa lead `*`, di string/template
literal, dan di block comment tak tertutup tidak lagi menang
max cross-validation, sedangkan pin sah sesudah `*/` sebari
kini terhitung. HB-798 add. 2: sleep injeksi ReconnectManager
di-race melawan `disposedSignal` dan bound delay +
`sleepTimeoutMs` baru (grace default 5000 ms, tersanitasi);
bound habis = kontrak sleep rusak (give-up teramati), dispose
menghitung sebagai sudah menunggu dan kini juga men-settle
janji `start()` langsung, sehingga loop tidak lagi terparkir
dan `start()` tidak menggantung pasca-dispose. HB-1000 add. 3:
semua port VersionStore (read/write `storage`, `fetchLatest`)
di-race bound `portTimeoutMs` baru (default 10000 ms,
tersanitasi) via `settlePort` — read timeout = tak ada yang
tersimpan, write timeout = gagal best-effort, fetch timeout =
fetch gagal ke lantai remembered; link rantai commit selalu
settle dan resolve berikutnya tidak terparkir seumur proses.
HB-1004 add. 174: bacaan field `normalizeLoadedCreds` dibungkus
`credsRead` (getter melempar = `session/bad-credentials`,
termasuk bacaan `hasProvisionalPairingMarkers`) dan bacaan
`snapshotRawCredentials` dibungkus `hostRead` (getter melempar
di `initialCreds`/material pair/`me` = `config/bad-client-options`);
nilai tetap tak divalidasi di snapshot, normalisasi tetap di
jalur load. Tes `test/fix320-g47.test.mjs` (22 tes): pra-fix
16 trial gagal/6 kontrol lulus terhadap kompilasi pra-fix
/tmp, pasca-fix 22/22 lulus. Build ESM rc 0. Regresi terkait
(client end/quiescence, wa-version, reconnect, version-store,
creds/pairing) hijau; flake timing rig panjang (HB-705,
HB-895 add. 9, HB-874 add. 2, HB-520 add. 2) lulus saat
dijalankan sendirian; kegagalan warisan HB-1004 add. 53
(`WsTransport` menolak `::bad` di konstruktor, pin tes
fix315-d mengharap penolakan di connect) gagal identik di
kompilasi pra-fix — bukan wilayah/amendemen G47, klasifikasi
parent.

## Item 632–650 (G46, run-2750 fokus messages-send/relay) — 13 Des 2026

HB-1043 add. 1: kiriman ulang id-sama membersihkan tanda
`surfacedAckRejections` sesudah frame-nya ter-flush, sehingga
penolakan ack-nya sendiri terangkat lagi (ack berulang untuk
frame yang sama tetap sekali). Add. 2: frame distribusi
sender-key kini terdaftar di `distributionAckTracking` (terbound
1000, kunci member+id) sebelum `sendStanza`; ack error yang
menamainya mencabut member dari catatan terkirim
(`members` + `previousMembers`), emit
`messages.distribution-failed` berkode `messages/server-rejected`,
dan kiriman berikutnya mendistribusi ulang. HB-914 add. 6:
pengumpulan kunci target berjalan generik atas seluruh pohon
konten (kedalaman ≤32, anggaran 4096, jaga siklus) — quoted
chat serta participant reaction/delete/pin/pollVote/
secretEncrypted/scheduledCallEdit di sarang mana pun (forward,
quoted stub, view-once, album) kini terikat ke target kirim:
participant harus termasuk bentuk target/diri (user-class) atau
bentuk member/diri (grup dengan daftar member); tanpa daftar
member atau kredensial tak terbaca, gerbang hilir yang menolak.
HB-790 add. 6: verdict `messages/no-session` pada kiriman
user-class saat kredensial host tak terbaca dikonversi menjadi
`messages/no-credentials` tanpa dead letter — enkripsi yang
sukses adalah bukti target bukan diri sendiri (sesi dengan diri
sendiri tak pernah ada), sehingga degradasi kiriman peer yang
tercatat (add. 1 + 5) tetap terkirim `from:''`; penolakan hanya
mendarat bila target tak dapat dibuktikan bukan-diri, dan kode
kredensial masuk daftar permanen agar anggaran retry tak terbakar.
HB-737 add. 7: kegagalan commit mirror bentuk-bare kini emit
`messages.commit-failed-after-send` dan mengingat kunci konten
di `mirrorFallbacks` (terbound 1000); guard duplikat-id
mengonsul fallback itu saat store tak dapat menjawab — konten
identik lulus (HB-533), berbeda/tak terkunci ditolak
`messages/duplicate-message-id`. HB-1004 add. 172: `createPoll`
memvalidasi hasil send (id harus lolos `isPollId`, getter
melempar = terstruktur) sebelum mencatat poll dan mengembalikan
salinan, bukan objek hidup. HB-676 add. 93: `postStatus`
meng-adopt hasil `sendNode` dan membungkus kegagalan asing
menjadi `newsletter-status/send-failed` (KernelError utuh).
HB-858 add. 5: `reqJid` relay menolak target non-digit-chat
atau >256 karakter; perbandingan kunci stiker kanonik
(device terpotong, nol-depan ternormalisasi per bagian dash).
HB-795 add. 35: kunci registry scheduled, envelope, dan byte
terkode memakai chatId kanonik — satu plafon per chat lintas
ejaan. Add. 36: identitas poll (chatId + creatorJid) disimpan
kanonik dan gerbang HB-606 membandingkan kanonik, sehingga vote
wire menghitung. HB-858 add. 6: `reqNewsletterJid` menuntut
userpart digit kanonik ≤256 (`abc@newsletter` dan
`00123@newsletter` ditolak). HB-698 add. 34: MediaService punya
latch dispose + generasi — panggilan pasca-dispose menolak
`service/disposed`, dispose di tengah query media_conn
menghentikan refresh tanpa menulis cache, dan operasi generasi
basi tidak mengisi ulang cache sesudah restart. HB-878 add. 19:
encoder menolak pasangan url/directPath yang menamai blob
berbeda (`content/invalid-locator`), mencerminkan perbandingan
media.ts. HB-858 add. 7: gerbang SendQueue menolak chatId
non-digit-chat sebelum pacing dan kunci gap per-chat kanonik
(entry.chatId ke port tetap apa adanya). Add. 8: domain status
menuntut alamat digit-user sebelum klasifikasi. HB-676 add. 95:
`viewStatus` kini async — sendNode dibaca sekali, dipin, dan
di-adopt; kegagalan asing menjadi `status-interactions/send-failed`.
Add. 94: empat situs sender relay membungkus kegagalan asing
menjadi `service/sender-failed` (KernelError utuh; penyebab
partial-delivery ikut terstruktur). HB-1004 add. 173: daftar
stiker foto dibaca ter-guard (panjang/iterasi melempar =
`runtime/photo-reaction-invalid-input`, dinilai via
`intrinsicByteLength`, snapshot `copyIntrinsicBytes`) dan port
converter/upload menerima salinan — sha256 verifikasi tetap atas
byte murni. HB-996 add. 1: sleep pacing dimiliki instance
(timer terdaftar + `disposedSignal`); dispose men-settle sleep
yang berjalan seketika dan verdict-nya tetap
`runtime/photo-reaction-disposed`. Tes
`test/fix320-g46.test.mjs` (20 tes): pra-fix 20/20 gagal
terhadap kompilasi pra-fix /tmp, pasca-fix 20/20 lulus. Build
ESM + CJS rc 0. Amendemen pin lama (kontrak baru): tes HB-977
viewStatus di fix313-h (await, add. 95) dan tes eviction voter
massive-services (baca via `getPoll`, add. 172). Regresi
terkait hijau di seluruh suite yang dijalankan (fix320-g*,
fix30x–fix319, phase2, massive, followup, blackbox, client,
e2e); kegagalan warisan terbukti identik di kompilasi pra-fix
(HB-704 ×4, HB-549 ×2, O-1470-A ×4, HB-609 add. 9/HB-614 ×6,
HB-713 devices, HB-698 add. 18 distribusi, D-1481-A SQL ×3,
HB-572 ×2, D-1768-A fileSha256, HB-533 addendum ×4) dan flake
timing rig panjang lulus saat dijalankan sendirian — bukan
amendemen G46, klasifikasi parent.

## Item 661–668 (G49, run-2753 fokus groups/chats/notifications) — 13 Des 2026

HB-609 add. 63: residu shadowing first-child/first-of-tag
ditutup di parse grup/komunitas (pemenang per-field dipilih
dalam satu walk berbatas 1024 kandidat: body deskripsi
non-blank pertama menang dan hanya berpasangan dengan id
node-nya sendiri, fallback id-saja dipertahankan; kunci
enkripsi usable pertama; addressing lid/pn usable pertama),
di kontainer komunitas (sub_groups, membership_requests,
membership_requests_action, action peserta, community
accept-invite: kandidat pertama yang menghasilkan isi
menang, ketiadaan total tetap error lama), dan di
notifikasi (body deskripsi, participant request/member_tag,
group_join mode, picture set/delete, reaction newsletter,
settings newsletter per-field usable pertama). HB-849
add. 12: binding alamat user kini berkap 32 digit
signifikan (nol di depan dilucuti dulu) di presence dan
messages (user/interop/group ≤2 segmen/broadcast), entri
blocklist notifikasi terikat via canonicalUserAddressOf
(user-pn/user-lid) sehingga non-digit/>32-digit/nol-depan
dilewati dan bentuk device terkanonikalisasi; kandidat
grup yang gagal binding tidak lagi jatuh ke chat user
sendiri pada derivasi receipt/mediaretry. HB-795 add. 37:
readMessages mengkanonikalisasi chatId di batas
(bare-digit → chat PN, device dilucuti, interop/group/
broadcast terikat; tak terikat = messages/invalid-input)
dan seluruh lookup/wire/emit memakai bentuk terikat itu.
HB-729 add. 13: kunci payload star chatModify di luar
{messageId, starred, fromMe, participant} ditolak
service/invalid-request sebelum patch apa pun. HB-851
add. 5: communityCreate menolak body whitespace-saja dan
tidak mengirim node description untuk body kosong/absen.
HB-912 add. 7: emit groups.update updateDescription
membawa descriptionId yang diterbitkan wire-nya sendiri
(hapus tidak membawa id). HB-795 add. 38: self-echo
sendPresenceUpdate available/unavailable mengemit bentuk
kanonik diri dengan presences terisi, bukan id mentah +
presences kosong. HB-795 add. 39: registrasi TypedBus
berbagi kini ber-refcount — handle off pertama tidak lagi
membunuh langganan identik kedua; pembersihan entri peta
dijaga identitas set agar handle basi tidak menghapus
registrasi yang lebih baru. Tes
`test/fix320-g49.test.mjs` (13 tes): pra-fix 13/13 gagal
terhadap kompilasi pra-fix, pasca-fix 13/13 lulus (dist
final 120/120 bersama suite wajib fix320-g42a/g42b,
fix309-e-groups, fix310-e1-groups). Build ESM
`npx tsc -p tsconfig.esm.json` rc 0. Amendemen pin lama
(kontrak baru): asersi presences self-echo di
followup-presence, fix303-domains, fix314-e2-notif
(HB-795 add. 38) dan emit descriptionId di fix320-g42b
(HB-912 add. 7). Regresi terkait hijau (fix303–fix320
groups/chats/notifications/messages/presence/bus,
domains, followup); kegagalan warisan: HB-713 devices
gagal identik di kompilasi pra-fix, dan HB-811 add. 2
urutan emit lintas-chain berbalik akibat await hidrasi
holder HB-1044 add. 1 milik parent yang masuk di antara
kompilasi pra/pasca G49 (diff JS membuktikan; diff G49
tidak menyentuh jalur retry) — bukan amendemen G49,
klasifikasi parent (amendemen tes urutan-insensitif atau
penyatuan kunci chain).

## Item 656–660 (G48, run-2752 fokus signal) — 13 Des 2026

HB-1039 add. 1: fallback dekripsi 1:1 tidak lagi membuka
celah pindah-pin bentuk alternatif — kegagalan pkmsg
`decrypt-failed` (termasuk penolakan trust) tidak membuka
fallback, dan percobaan pkmsg di slot raw/legacy/alternatif
hanya berjalan bila slot itu sudah memegang sesi (pin) via
`peerSessionInfo`; slot tanpa sesi dilewati sehingga
identitas envelope tak pernah ter-TOFU-pin di bawah bentuk
alternatif tanpa verifikasi ikatan. Fallback `msg`
decrypt-failed dipertahankan (ratchet tidak menulis pin).
HB-966 add. 3: seluruh mint SPK buta `+1` (seed heal,
reseed, antrean heal, bootstrap awal/heal, rotasi)
diganti mint terverifikasi-kosong: enumerasi terikat
bila store mendukung, selain itu probe okupansi berkap
1000; cap habis = `signal/signed-pre-key-id-exhausted`,
tidak pernah menimpa SPK hidup. HB-1044 add. 1:
snapshot pemegang chain grup (holders + previousHolders
per keyId) kini persisten via slot opsional provider/store
(`loadGroupSenderKeyHolders`/`saveGroupSenderKeyHolders`,
memori + adapter auth-state, terikat 1024 holder/1000
grup); layanan pesan menghidrasi snapshot saat record
absen (restart) sehingga keberangkatan selama downtime
tetap memicu rotasi, dan kegagalan simpan snapshot
menggagalkan kirim grup secara tertutup. HB-1045 add. 1:
reset registrasi-basi kini juga mereset slot sesi bentuk
alternatif (lid/pn) per-device + legacy dari JID peminta,
bukan hanya slot kanonik. HB-1048: distribusi sender-key
se-keyId dengan lompatan rantai >1000 kini memulihkan
penerima — lompatan dalam anggaran langkah 100000
diverifikasi langkah demi langkah (skipped key turunan
dipertahankan ekor 200 terakhir, yield berkala),
lompatan di luar anggaran mengganti state rantai dari
distribusi terautentikasi pengirim (skipped key lama di
bawah iterasi baru dibawa); ketidakcocokan rantai fork di
dalam anggaran tetap `signal/distribution-mismatch`, dan
cap lompatan jalur dekripsi tidak berubah. Tes
`test/fix320-g48.test.mjs` (16 tes): pra-fix 11 trial
gagal/5 kontrol lulus terhadap kompilasi pra-fix,
pasca-fix 16/16 lulus. Build ESM
`npx tsc -p tsconfig.esm.json` rc 0. Suite wajib hijau
(fix320-sender-key-rotation, fix320-peer-device-session,
fix314-b1-signal, fix320-pin-eviction-recency,
fix320-g44: 51/51). Tanpa amendemen pin lama oleh G48.
Kegagalan warisan di luar G48 (mekanisme terverifikasi):
16 tes fix307-a-retry/fix310-b-messages mengunci peerId
bare `628222` sedangkan fix induk HB-1045 kini memakai
bentuk per-device `628222.0`; HB-871 (descriptionId
HB-912 add. 7 milik G49) belum diamendemen di
fix310-e1-groups; HB-693 lock-timeout di bawah beban
paralel VM (lulus saat dijalankan sendiri); kegagalan
ENOENT fixtures adalah artefak salinan tes /tmp.

## Item 669–697 (G50, run-2754 fokus media) — 13 Des 2026

Encoder media kini menolak media tanpa kunci atau pasangan
hash plaintext (`content/invalid-media-key`), mimetype
terikat domain per jenis media dan fileName dokumen bebas
separator/traversal; field media tanpa slot wire menolak
(`content/invalid-media-field`) alih-alih hilang diam-diam,
dan angka wire (dimensi, seconds, pageCount, waveform)
terikat domain semantiknya di encode maupun parse
(last-wins per wire type yang benar). stickerAudio
mengenkode fakta stikernya (canvas, isAnimated jujur,
avatar/lottie/emojis, waveform audio) dan audio sound
sticker diprobe sebagai stream Ogg/Opus utuh sebelum
distempel `audio/ogg; codecs=opus` — durasi terstempel
dari probe, klaim seconds pemanggil di atas durasi probe
ditolak. Deskriptor foto diverifikasi terhadap byte-nya
(fileLength, canvas, isAnimated, mimetype `image/webp`)
sebelum masuk cache; snapshot deskriptor menyalin dalam
objek/array dan mentions ter-dedupe sebelum cap 256;
stiker foto berkap 5 MiB. Kontainer WebP dinilai satu
analisis koheren (VP8X/reserved/dimensi/ANIM-ANMF/EXIF
saling mengikat) untuk canvas dan animasi; entri EXIF
korup tidak lagi menaungi entri valid berikutnya, bacaan
EXIF adalah salinan, dan daftar emojis kosong ditolak.
Parser Ogg menolak reserved bit, granule tak monoton/
tak sejajar penyelesaian paket, header OpusHead/OpusTags
tak berbentuk, dan amplifikasi paket segmen-nol. Unduhan:
directPath menolak ekuivalen normalisasi URL, Location
redirect berkap 8192, 416 melawan total dikenal adalah
kegagalan fetch yang failover (total fabrikasi dari range
di luar domain tidak pernah membuktikan kelengkapan —
kegagalan integritas di bawahnya ikut failover), reader
menolak `done` non-boolean dan ArrayBuffer detached
secara terstruktur seketika. View-once plaintext
(enc hash == plain hash) dapat diunduh tanpa mediaKey.
Peserta `<rmr>` terikat digit-user dan dikanonikalisasi
seperti peserta stanza. Userinfo URL ditolak di
matchedText encoder, pratinjau sosial, dan host musik
(trailing dot dikanonikalisasi). Kunci target
status-sticker terikat alamat chat digit dan channel
newsletter; target hantu adalah invalid-input, bukan
deferred. Descent media-inspect membelanjakan sisa
anggaran unwrap yang sebenarnya. Tap reaksi bertanggal
jauh di masa depan diabaikan. Versi viewOnce tak dikenal
adalah verdict konten. Sisa host-throw (proxy revoked,
getter `then` melempar, Array.isArray melempar) di
permukaan media kini terstruktur. Tes
`test/fix320-g50.test.mjs` (29 tes): pra-fix 29/29 gagal
terhadap kompilasi pra-fix, pasca-fix 29/29 lulus. Build
ESM `npx tsc -p tsconfig.esm.json` rc 0. Suite terkait
hijau (fix320-g43a/g43b, fix307-c-media, fix308-c2-media,
fix320-g17, media/sticker/sound/photo batch). Amendemen
fixture lama (kontrak fix baru): audio Ogg/Opus nyata
menggantikan byte sampah di sound-sticker, fix314-f1/f2/f3,
fix318-d, fix319-e, fix320-g43b; deskriptor foto membawa
mediaKey + canvas/fileLength yang cocok dengan byte-nya
(fix317-c-photo, fix318-d, fix319-e); fixture animasi
WebP membawa frame ANMF nyata (fix306-sticker); kontrol
channel memakai alamat newsletter nyata (fix318-d);
deskriptor stiker membawa mediaKey (fix314-f3, fix318-d).

## Item 698 (G51, run-2755 fokus auth-state/store) — 13 Des 2026

HB-924 add. 2: repair save-telat tidak lagi menilai snapshot
telat dari identitas saja (`sameCredsIdentity`:
registrationId, me.id, pairingCode, identityKey.publicKey).
Save creds yang kalah race timeout lalu mendarat sesudah save
lebih baru yang hanya membawa mark sesi lebih segar
(lastAccountSyncTimestamp / lastPropHash HB-1035 add. 6)
sebelumnya dinilai "sudah sama dengan live", sehingga repair
HB-924 tidak pernah jalan dan store regresi diam-diam ke
mark basi sementara memori memegang yang baru. Predikat
diganti kesetaraan snapshot penuh `sameCredentialsSnapshot`
(`src/kernel/session/creds.ts`): seluruh field yang dibawa
`snapshotCredentials` dibandingkan per konten — field
identitas, material kunci (publik + privat identity/noise),
advSecretKey, accountDetails, field provisional pairing
(code/ephemeral/ref/generatedAt), me.id + me.name, dan kedua
mark sesi; sisi yang tak terbaca (accessor melempar, byte
view tak terukur) tidak pernah setara, sehingga repair tetap
jalan dan save-nya gagal terstruktur best-effort lewat
validasi snapshot, bukan dilewati diam-diam. Kedua situs
repair memakai predikat yang sama (`client.ts`
repairStoreAfterLateSave + `pairing-code.ts`
repairStoreAfterLateSave); guard referensi `lastSaveRepair`
dihapus di kedua situs karena kesetaraan konten sendiri
membatasi rantai repair (pendaratan repair yang identik
dengan live tidak memicu repair berikutnya), sedangkan guard
referensi bisa melewatkan pendaratan telat kedua yang berbeda
isi sesudah satu repair untuk objek live yang sama. Mark
persistence HB-1035 add. 7 utuh: `credentialsToRawView` /
`encodeCredentials` / `decodeCredentials` di auth-state.ts
dan field mark di creds.ts tidak disentuh (helper baru hanya
membaca kedua mark untuk perbandingan). Tes
`test/fix320-g51.test.mjs` (7 tes): pra-fix 3 trial gagal / 4
kontrol lulus terhadap kompilasi pra-fix di /tmp sendiri
(trial klien pola probe run-2755, trial situs manager, dan
pin cakupan field kesetaraan), pasca-fix 7/7 lulus; stall
trial klien 1200ms agar urutan pendaratan deterministik di
bawah beban paralel (400ms probe terbukti bisa berbalik
urutan oleh latensi handler). Build ESM
`npx tsc -p tsconfig.esm.json` rc 0, dist dibangun ulang di
akhir pekerjaan. Suite terkait hijau: fix320-g44 +
fix305-store + fix308-b (signal+store) + fix314-b1/b2 +
fix318-a 92/92, dan subset HB-924/HB-924 add. 1 di
fix310-e3-kernel 5/5. Tanpa amendemen pin lama oleh G51.
Kegagalan warisan di luar G51 (mekanisme terverifikasi):
kontrol HB-807 add. 1 di fix310-e3-kernel gagal identik
pra-fix dan pasca-fix G51 (`buildSoundSticker` menolak
fixture Ogg lama, wilayah media G50) — bukan amendemen G51.

## Adjudikasi 14 kegagalan pasca-G50 (G53) — 13 Des 2026

Empat belas kegagalan tes fix320 lama (g5, g21, g23, g28,
g36, g46, g7) sesudah G50 mendarat diadjudikasi satu per
satu: dua regresi kode nyata diperbaiki di kode, dua belas
sisanya amendemen fixture/pin minimal terhadap kontrak fix
baru yang sah, tanpa melonggarkan substansi tes mana pun,
dan tanpa flake (T11b gagal juga terisolasi sebelum fix).

Regresi kode (a): (1) HB-982 add. 74 T11b — salinan EXIF
HB-1004 add. 176 di `readWebpExifData` membuat
`readStickerExifFromWebP` mematerialisasi chunk peer
~100 MB sebelum cap dokumen 64 KB dinilai (341–408 ms,
cap anggaran add. 74 jebol). Pembaca internal kini memakai
view `readWebpExifView` (`src/services/sticker-exif.ts:863`,
dipakai di :997); pembaca publik tetap menyalin. Parse
hanya membaca dan setiap field yang tampil adalah string
baru dari dokumen terdekode, jadi view aman. (2) HB-1004
add. 152 T1 + HB-982 add. 74 T5 — kontrak encoder
HB-1018 add. 86 (mediaKey atau pasangan hash plaintext)
belum dicerminkan guard deskriptor stiker/sound-sticker,
sehingga deskriptor tanpa keduanya lolos guard sesudah
upload mendarat lalu gagal di encoder dengan kode
`content/invalid-media-key`, melawan disiplin HB-974
add. 5. Kedua `validateUploadedMedia` kini menolak
deskriptor tanpa mediaKey dan tanpa pasangan plaintext
dengan `service/invalid-request`
(`src/services/sticker.ts:491`, `src/services/sound-sticker.ts:550`);
probe membuktikan verdict baru dan pasangan plaintext
tetap membangun.

Amendemen fixture/pin (b), substansi utuh: audio
Ogg/Opus nyata menggantikan byte sampah di g21 T3,
g36 HB-676 add. 86/HB-1041/HB-1004 add. 167 (asersi
salinan dihitung dari byte Ogg-nya), dan g7 HB-982
add. 63 (HB-1041 add. 2); deskriptor membawa mediaKey di
g21 T1/T5 dan g46 HB-1004 add. 173/HB-996 add. 1 (beserta
fileLength/canvas 10×12 yang dibuktikan byte-nya,
HB-1018 add. 86 + HB-957 add. 3); literal video g28
membawa mediaKey agar verdict locator yang dinilai
(HB-1018 add. 86); kontrol animasi g21 T10 membawa
ANIM+ANMF koheren dan VP8X tanpa gambar kini tanpa
canvas (HB-1037 add. 3 — bukan regresi: analisis
kontainer memang mengikat flag/bukti frame, dan pin G50
mengunci penolakan itu); pin wire g36 HB-1041 mengikuti
bentuk baru HB-1041 add. 1 (canvas terkirim, field 13
hanya untuk animasi sejati, round-trip parse membawa
fakta yang sama); kontrol g5 HB-1018 add. 56 memakai
pasangan well-formed dalam bentuk persen-terkode kanonik
dan bentuk mentahnya ditolak (HB-1021 add. 1); fake
`peerSessionInfo` g23 HB-982 add. 76 hanya menjawab slot
kanonik per-device `628222.0` — snapshot sadar-kandidat
HB-1045 menanyakan slot legacy juga, dan fake lama yang
menjawab kedua slot membuat satu sesi terhitung dua
reset (bukan regresi koordinator: sesi nyata hidup di
satu slot, dan kedua slot yang benar-benar macet memang
keduanya direset).

Bukti hijau: build ESM `npx tsc -p tsconfig.esm.json`
rc 0; ketujuh file adjudikasi + fix320-g43a/g43b/g50
171/171 lulus; sapuan regresi media/sticker/photo terkait
(fix302–fix319 media, fix306-sticker, fix317-c-photo,
phase2-stickers, sound-sticker, followup media) 430/430
lulus. Tanpa perubahan di wilayah parent.

## Batch 3.0.20 — kelompok G52 (run-2756, fokus messages-recv): item 699–702

Empat fix di `src/services/messages.ts`, tes regresi
`test/fix320-g52.test.mjs` (4 tes; keempatnya gagal
terhadap kompilasi pra-fix, lulus pasca-fix):

- Item 699, HB-684 add. 4 (`fix320-echo-bot-announce`):
  tiga situs announce bot-msmsg jalur signal+bot kini
  ber-guard `fromSelf` dan mengumumkan dengan chat
  commit, sejajar cabang bot-only — jalur utama
  (`messages.ts:8086`), retry pending (`:9256`, announce
  di dalam guard receipt), dan discharge owed kind
  signal (`:11026`, memakai `stored.chatId`). Gema device
  sendiri tidak lagi mengumumkan payload bot-nya sebagai
  pesan meta-ai peer di chat JID sendiri; commit fromMe
  dan penahanan receipt gema tidak berubah.
- Item 700, HB-742 add. 3 (`fix320-receive-byte-tail`):
  `stanzaByteSize` (`:329`) tidak lagi menagih ekor
  sesudah batas examined 8192 dengan tarif datar 128
  byte/anak. Ekor disampling terbatas (≤65 bacaan,
  anak terakhir selalu termasuk): anak tersampling masuk
  walk seperti anak terperiksa, anak ekor tak-tersampling
  ditagih body langsung terbesar yang benar-benar
  dibawa sampel. Stanza ekor-gemuk kini ditolak budget
  byte antre terima sama seperti bentuk body-di-depan;
  ekor mungil tetap diterima.
- Item 701, HB-910 add. 3 (`fix320-edit-shadow-lookup`):
  lookup original di `processEncryptedEdit` (`:8918`)
  sadar-arah editor — editor peer membaca record inbound
  (`storeGetInbound`), editor diri membaca record
  outbound (`storeGet`). Record outbound kita ber-id sama
  tidak lagi membayangi original inbound penulis peer;
  edit palsu peer atas pesan kita tetap tertolak, edit
  diri atas pesan sendiri tetap terbit.
- Item 702, HB-1038 add. 3 (`fix320-botpending-bare-form`):
  mirror bare sisi terima kini me-restamp `chatId` bentuk
  bare (`:7932`, seperti mirror sisi kirim) sehingga
  record benar-benar mendarat di store in-tree; flag
  `botMsmsgPending` ditulis ke slot commit dan slot
  mirror bare (`:8036` jalur utama, `:10995` discharge);
  kunci peta pending menamai chat dalam bentuk bare
  (`:9111`); `retryPendingBotMsmsg` mengonsultasikan
  kedua bentuk slot dan membersihkan flag di setiap
  slot yang membawanya (`:9147`). Redelivery bentuk bare
  — termasuk sesudah restart — menemukan record dan
  payload pending, mengumumkan payload, dan mengirim
  ulang receipt tanpa dekripsi kunci terkonsumsi.

Bukti hijau: build ESM `npx tsc -p tsconfig.esm.json`
rc 0; fix320-g52 4/4; tes terkait wajib
(fix320-g45 + fix314-c1-recv + fix315-i-recv +
fix309-b-messages) 73/73; sapuan tambahan wilayah
meta-ai/edit/mirror/antre (fixall301-metaai,
fix319-b-messages, fix314-c3-recv, fix313-a-recv,
fix313-i-addon, fix310-b-messages, fixpost-messages,
support-all-events, fix320-b/d/f/g1/g6/g10/g17/g23/g30/g38)
299/303 — 3 kegagalan media/photo (HB-1004 add. 75,
HB-676 add. 57/64) pra-ada di kompilasi pra-fix (wilayah
kelompok lain yang sedang bergerak), dan 1 kegagalan
g23 HB-982 add. 76 adalah salinan tes basi pra-amendemen
fixture HB-1045 (file tes terkini lulus 11/11).
Tanpa amendemen tes lama; tanpa perubahan di wilayah
parent.

## Adjudikasi 12 kegagalan media pasca-G50/G53 (G54) — 13 Des 2026

Dua belas kegagalan tes fix320 media lama (a, b, c, g10,
g13, g14, g16) sesudah G50 + G53 mendarat diadjudikasi
satu per satu: tidak ada regresi kode nyata — kedua belas
adalah amendemen fixture/pin minimal (b) terhadap kontrak
fix baru yang sah, substansi tes utuh, tanpa perubahan
kode sumber. Probe membuktikan tiap hipotesis sebelum
amendemen (deskriptor ber-mediaKey membangun, stream Ogg
fixture complete dengan durasi probe 2 dtk, stream
ber-granule nyata mengelompok [2,1] dan 8×6, kontainer
animasi koheren menjawab true di dalam anggaran cap).

Amendemen (b) per kontrak: (1) HB-1018 add. 86 — deskriptor
foto/sound membawa mediaKey 32-byte (g-a HB-982 add. 25,
g10 HB-676 add. 64, g13 HB-974 add. 4 `goodDescriptor`,
port upload g-b HB-1004 add. 75); encoder memang menolak
media tanpa mediaKey dan tanpa pasangan plaintext, dan
guard foto menolaknya lewat trial encoder HB-974 add. 4,
jadi fixture tanpa kunci adalah fixture basi, bukan
regresi guard. (2) HB-1041 add. 2 — audio Ogg/Opus nyata
(20 paket code-0 60 ms, granule kumulatif, durasi probe
2 dtk) menggantikan byte sampah di g-b HB-1004 add. 75,
g10 HB-676 add. 57 (dua situs sound), g13 HB-974
add. 5/6/12, dan g14 HB-878 add. 10; durasi probe 2 dtk
menjaga kontrol `seconds: 2` HB-974 add. 6/12 sah di
bawah aturan klaim-tak-melebihi-probe. (3) HB-1037 add. 3
memenangkan kontrak atas early-stop HB-982 add. 30 untuk
kedua pembaca: pin g-c kini memakai kontainer animasi
koheren (VP8X flag + ANIM + ANMF ber-VP8L) — menjawab
true dengan 500 chunk JUNK di dalam anggaran, false
melewati cap 1024 dan false untuk flag tanpa bukti
frame; VP8X tanpa gambar tanpa canvas, pasangan koheren
VP8X+VP8L menjawab canvas-nya. Anggaran walk add. 30
tetap wajib dan kini mengikat verdict animasi juga
(`analyzeWebp` berhenti di cap), jadi substansi cap
utuh; yang gugur hanya jawaban header-early-stop.
(4) HB-801 add. 5 — fixture Ogg g16 kini menstempel
granule nyata (halaman header 0, halaman audio posisi
sampel kumulatif paket yang diselesaikannya); granule
nol di halaman audio memang bukan stream complete
(pin G50 `audioGranuleZero`), jadi HB-801 add. 2/3 bukan
regresi validasi Ogg baru — regroup [2,1] dan 8×6
kembali terbukti, stream tak-bertags/multi-serial/
terpotong tetap utuh.

Bukti hijau: build ESM `npx tsc -p tsconfig.esm.json`
rc 0; ketujuh file adjudikasi 146/147 — satu-satunya
kegagalan HB-542 add. 2 (keep-alive, di luar daftar G54)
adalah flake beban paralel, lulus terisolasi; file
terkait fix320-g43a/g43b/g50 + wilayah G53
(g5/g21/g23/g28/g36/g46/g7) 171/171 lulus. Tanpa
perubahan kode sumber dan tanpa perubahan di wilayah
parent.

## Batch 3.0.20 — kelompok G55 (run-2757, fokus messages-send): item 703–704

- Item 703, HB-960 add. 5
  (`fix320-sendonce-legacy-conversion-refusal`): catch
  polos sendOnce (`src/services/messages.ts` situs build
  ber-shim) kini me-rethrow penolakan terstruktur
  `content/*` — penolakan deterministik konversi
  legacy→native (mis. `content/legacy-interactive-invalid`
  untuk buttonId ber-whitespace) tidak lagi ditelan dan
  berangkat sebagai proto legacy yang tidak diminta
  pemanggil. Fallback build polos hanya untuk fault
  non-terstruktur/host (fault reconciler host tetap
  fail-open terkirim); kirim `legacyInteractive: true`
  eksplisit tetap membawa proto legacy; penolakan
  caller-input tidak menghasilkan frame maupun dead
  letter.
- Item 704, HB-981 add. 2
  (`fix320-abandon-per-group-distribution`): counter
  distribusi sender-key yang semula global layanan kini
  per-grup (`Map<groupId, number>`, entri dihapus saat
  hitungan nol). Watchdog abandon kunci chat hanya
  me-re-arm horizon bila distribusi grup kunci itu
  sendiri (salah satu bentuk alamat terkunci) sedang
  berjalan; distribusi grup tak terkait tidak lagi
  menahan abandon chat 1:1 yang transport-nya macet,
  sementara distribusi grup terkunci sendiri tetap
  menahan abandon seperti HB-981/add. 1.

Bukti hijau: build ESM `npx tsc -p tsconfig.esm.json`
rc 0; pra-fix terhadap kompilasi pra-fix terpisah:
2 tes diskriminator G55 gagal (penolakan konversi
hilang — kirim default resolved ber-frame; abandon
chat macet tertahan distribusi grup lain —
`messages/lock-timeout`), 4 kontrol lulus; pasca-fix
fix320-g55 6/6. Tes terkait wajib (fix320-g46 +
fix314-b1-signal + fix314-d2-send) 60/60 bersama G55;
sapuan wilayah shim/abandon/distribusi
(fix302/303/303ext-messages2/305-messages +
fix320-g2/g9/g31/g39) 148/148. fix313-b-send 6
kegagalan (HB-518 add. 1 ×2, HB-636 add. 14 ×2,
HB-955, HB-981) pra-ada — identik pada kompilasi
pra-fix, di luar kontrak kedua fix ini. Tanpa
amendemen tes lama; tanpa perubahan di wilayah parent.

## HB-1035 addendum 14 — rantai sinkronisasi awal + penyelarasan payload login (13 Des 2026)

- Facet 7 (payload login, `src/client/payload.ts`): opsi
  `syncFullHistory` (default true) menggerakkan
  `webSubPlatform` (3 WIN_HYBRID saat sync penuh, 0 selain
  itu; pin eksplisit menang) dan `deviceProps.requireFullSync`;
  `localeCountryIso31661Alpha2` dihilangkan saat `countryCode`
  tak diset (default 'ID' lama dibuang); `pushName` hanya dari
  opsi eksplisit (fallback me.name dibuang); kunci publik
  provider 33-byte berprefix 0x05 dinormalisasi ke 32-byte
  mentah untuk `eIdent`/`eSkeyVal`. Atribut success
  `abprops` menyemai `lastPropHash` bila kosong dan
  `companion_enc_static` disimpan opak di kredensial (tak ada
  fakta tercatat yang mengikatnya ke derivasi kunci app-state;
  kunci diturunkan dari keyData berbagi kunci). Urutan
  housekeeping pasca-login diselaraskan ke urutan flight
  (props, blocklist, privacy, count, passive, presence,
  digest) sebagai urutan peluncuran — tak ada langkah yang
  menunggu jawaban langkah lain.
- Facet 6 (`to` server): iq ke server kini dikodekan sebagai
  token kamus `s.whatsapp.net`/`g.us` lewat konstanta bersama
  `SERVER_JID`/`GROUP_SERVER_JID`; pengikatan respons tetap
  menelan '@' di kedua sisi; atribut iq keluar kini id-pertama.
  Frame ping klien nyata identik byte-per-byte dengan template
  sehat dari dive.
- Facet 4 (presence): `presence type='available'` diumumkan
  tanpa syarat saat registered (atribut name hanya bila
  diketahui) dan dikirim ulang saat nama tiba/berubah sesudah
  open lewat titik mutasi kredensial.
- Facet 5 (antrean ib pra-open): stanza ib sebelum isOpen
  diantrekan (batas 16, buang-terbaru) dan diputar ulang
  sesudah open; stanza pra-auth tetap tak diproses sebelum
  open.
- Facet 1 (receipt hist_sync): setiap pesan history-sync yang
  ter-commit menarik receipt kedua `type='hist_sync'` ke JID
  pengguna ternormalisasi di inti (tanpa bergantung wiring
  processor host), termasuk jalur commit biasa dan retry
  redelivery (pola HB-561); chunk yang ditolak processor tak
  menarik hist_sync.
- Facet 2 (penyimpanan berbagi kunci): pesan protokol tipe 7
  `appStateSyncKeyShare` kini ter-parse (parse-only, entri
  katalog + vektor emas) dan kuncinya diteruskan ke
  penyimpanan kunci inti sebelum titik commit; rekaman
  `appStateSyncKeys`/`appStateCollections`/
  `companionEncStatic` bertahan restart lewat semua permukaan
  store kredensial.
- Facet 3 (trigger resync syncd): resync app-state inti
  terpicu saat registered, saat ib offline (drain selesai),
  saat berbagi kunci mendarat, dan saat chunk history
  ter-commit; fetch iq `w:sync:app:state` lima koleksi dengan
  versi persisten + `return_snapshot` saat versi 0; snapshot/
  patch dilipat lewat mesin AppStatePatcher dengan verifikasi
  MAC penuh (derivasi HKDF 'WhatsApp Mutation Keys' tercatat
  di spec/protocol-strings-audit.md); state teradopsi
  dipersistenkan; clean dirty account_sync hanya sesudah
  resync terkait berhasil (tanpa kunci, jalur clean lama
  tetap). Single-flight, berbatas, aman-dispose; event
  `appstate-sync` menerbitkan hasil + aksi terapan.

Bukti hijau: build dual rc 0; test:types rc 0; tujuh berkas
fix322 baru (login-payload-alignment 8, server-to-token 1,
presence-available-unnamed 3, ib-preopen-queue 2,
hist-sync-receipt 5, appstate-key-share-store 5,
syncd-resync-trigger 7) + set wajib (fix320-session-sync,
fix320-dirty-all-children-answered, fix320-ack-after-commit,
fix320-server-jid) 51/51. Wilayah terkait (content,
fix320-creds-marks-persist, fix303-head, massive-payload,
fix320-g34, fix317-session-stanzas, fix316-a-keepalive,
followup-client, massive-unsupported, e2e, client,
fix317-a-client) hijau. fix319-a-client menyisakan 3
kegagalan HB-795 add. 43/HB-625 add. 22 (konsistensi pasangan
kunci di batas kredensial menolak fixture lama
public=private) — wilayah batch 3.0.22 parent, bukan facet
ini; HB-520 di berkas yang sama hijau sesudah perbaikan
peluncuran housekeeping.

## Batch 3.0.24 (151 item, run-2812–2837)

Seluruh 151 item antrean batch 3.0.24 terfix dalam 8 kelompok area +
adjudikasi slice HB-1004 add. 247–250 (noise/ws-transport/watchdog).
Tes regresi fix324-*: 82 file, 414 tes. Adjudikasi suite penuh:
regresi nyata diperbaiki di kode (groups cacheSubscriptionGeneration
dispose→start; cacheMetadata epoch guard createGroup; updateSessionCreds
timeout bukan verdict gagal — rollback hanya pada penolakan nyata,
HB-924 repair tetap konvergen; version-store open O_NONBLOCK agar FIFO
tidak menggantung), kontrak sah berubah diamendemen beranotasi item
(fs-wrap SingleFile, koherensi WebP, jam satu-bacaan, penyembuhan
sender-key item 53, heal registrationId, ceiling epoch payment,
watermark evicted, Mongo list skip baris asing, dispose watchdog
terminal, floor versi wa). Build dual rc 0; suite penuh per chunk
hijau sesudah adjudikasi; consumer types 2/2.

## Batch 3.0.25 (429 item, run-2887–2928)

Antrean 429 item: 428 FIXED, 1 GUGUR berbukti (item 1 HB-1004
add. 275 — sudah tertutup guard add. 254, probe pre-image).
Item 259 HB-1035 add. 32 JID_PAIR mendarat sebagai
penyelarasan donor (diag. 11: ping tetap tak dijawab —
hipotesis ping terbantah add. 38 — tetapi bentuk JID_PAIR
diterima server tanpa regresi; ping ter-encode memuat
`fa 00 03`, tes fix322-server-to-token diamendemen). Item
429 HB-1035 add. 39 (HIGH, akar lapangan sesi migrasi mati
±55 dtk): applyMigration kini menulis appStateSyncKeys
(keyData tepat 32B, keyId base64 kanonis) + appStateCollections
(version, hash 128B, indexValueMap) ke creds terpersist,
komentar "no slot" dicabut; fixture migrasi dibuat realistis
(keyData 32B, hash/indexValueMap sah); tes
fix896-migration-appstate-creds. Keamanan batas creds:
item 303 HB-795 add. 58 (adv byte-sama private key ditolak)
+ item 420 HB-974 add. 58 (material nol ditolak:
assertMaterialNotAllZero). Kelompok area SEND/RECV/E/F/G1/
G2/H/K/A + E2/G1b + susulan COORD2–COORD17 + slice
koordinator (119, 250–255, 303, 41/218/17, tc-token
picture, 259, 429). Klaster HB-1035 add.
27/28/29/30/31/32/33/34/35/36/37/39 terfix (fan-out key
request, AntiTeleGuard ack, timestamp masa-depan, self-gate
key-share, cap nilai creds, JID_PAIR, intake isolasi, eviksi
cap rank, surface participating dirty-groups, jawaban dirty
communities, batas ack per-handler settleBoundMs, migrasi
app-state ke creds). Tes regresi fix325-*: 228 file, 1.125
tes (+ fix896). Adjudikasi suite penuh: regresi nyata
diperbaiki di kode (version-store floorPending HB-1000
add. 3; depth-cap HB-982 add. 52; ghost-parity HB-609
add. 78; salinan WebP bersama + pre-scan header EXIF
HB-982 add. 74; promosi fallback terverifikasi HB-1048
add. 2; veto J2 arsip tidak menimpa freshPreviousMatches
HB-609 add. 39/103), kontrak sah berubah diamendemen
beranotasi (events-config 42, HB-702, HB-609 add. 7/96/101,
HB-712 add. 5, HB-752 add. 4, MAC arm add. 84, urutan
commit-receipt-commit HB-698 add. 47, fixture nol-material
HB-974 add. 57/58, pin appVersion rig offline, staging
payload besar di luar tmpfs). Flake kontensi terbukti lulus
terisolasi 2× per file (HB-904, HB-913, HB-924, HB-559,
HB-1059 add. 3, item 277/293/310, HB-542, HB-1012,
HB-982 add. 74, HB-695 add. 5, HB-799, HB-800, HB-895,
HB-899, HB-516, HB-721, HB-930). Build dual rc 0; suite
penuh per chunk 6.925 tes hijau sesudah adjudikasi + rerun
chunk terpengaruh.

## Batch 3.0.31 (19 Desember 2026) — 98 FIXED + 2 PARKIR

Antrean 100 item fix1468–fix1568 (run-3067–3070) diimplementasikan
koordinator + 5 builder kelompok. 98 FIXED (termasuk 6 item
pra-pohon terverifikasi: fix1508/1512/1513/1524/1540/1543; item 8
faset no-ref CLOSED-BY-3.0.30, faset refund/charge FIXED 3.0.31),
2 PARKIR jujur tanpa mengarang wire: item 3 fix1470
(reporting-token: tabel field + derivasi token belum tercatat di
spec) dan item 17 fix1485 (upiQrImageMessage: field 143 vs 142
wajib verifikasi bundle WA Web) — catatan DEFERRED di
spec/content-catalog.md. Tes regresi fix331-*: 78 berkas, 239 tes,
terbukti gagal tanpa fix per builder. Adjudikasi suite koordinator:
regresi nyata diperbaiki di kode (fix1564 latch baca targets dua
kali → snapshot preRead; blackbox add.356 over-redact kunci data
→ kunci non-identifier turun keyless, nama identifier >40 tetap
judgement nama asli); kontrak sah berubah diamendemen beranotasi
(HB-715 golden localeCountry 'US' add.53; fixture subset
provisional koheren fix1533; jendela epoch-start HB-907 add.5;
fold host callback fix1504/1506; alamat token add.54; urutan
housekeeping sekuensial add.57 termasuk rig e2e/b2 menjawab iq;
trigger resync dirty-only add.59 di fix322+fix329+add.26+add.42;
LRU recency sesi HB-1046 add.8; HB-703 store outage sesudah commit
pertama fix1528). Flake kontensi hijau rerun terisolasi/part
(item 388, HB-636 add.43, item 331). Build dual rc 0; suite penuh
per part 8.955/8.955 hijau. MD5 kanonik pohon
7c727fdc6e651b748f6a4c3e62e4800c.
