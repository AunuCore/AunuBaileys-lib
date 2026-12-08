# Fase 2 — Laporan: Hunt Super Deep + Alokasi Penuh (28 November 2026)

**Pohon:** `~/workspace/aunucore-v3/` (codename `aunucore-v3`; nama final
produk belum dipilih Aunu — jangan karang nama final).
**Brief Aunu (16:52 WIB):** hunt manual super deep atas v3 lokal, dan
alokasikan SEMUA fitur di API agar connect total — semua izin di-approve.
**Batas:** lokal saja (tanpa publish, push, remote, koneksi sungguhan,
kredensial sungguhan); clean-room (tidak ada salinan kode 2.x — hanya
fakta protokol/permukaan; tidak ada nama pihak ketiga di pohon);
gaya `AGENTS.md` persis (TS strict, tabs, single quote, tanpa semicolon,
named exports, tanpa `any` baru, error terstruktur saja).
**Tally sesi:** **90 nomor + 182 addenda, next HB-526.**

## Ringkasan eksekutif

- **Hunt Gelombang 1:** 32 temuan bernomor ter-fix (1-A: 20; 1-C: 12)
  + temuan Gelombang 1-B (direkonstruksi dari tes — worker-nya selesai
  tanpa laporan akhir) + temuan parent #1 (`register()`).
- **Temuan heartbeat HB-513–525:** 13 nomor ter-fix, masing-masing +
  tes regresi yang terbukti GAGAL di kode pra-fix.
- **Alokasi:** bentuk konten **31/31 NYATA** (0 `PENDING`); event
  **39 nama terdaftar, 8 di-emit kode**; opsi config **45 bernama + 2
  dikecualikan tercatat**; layanan domain **85 method async publik NYATA
  + 106 method bernama melempar `service/unsupported`**; SignalProvider
  nyata di atas libsignal; rig fake-server E2E connect-total **5/5**.
- **Gerbang akhir:** `npm run build` 0 error; `npm test` **246/246**
  (56 Fase 0/1 + 190 baru); tes konsumen ESM+CJS lulus; grep kata
  terlarang NIHIL kecuali baris warisan Fase 1 di `WORKLOG.md:149-150`
  (mendokumentasikan pola grep itu sendiri — pengecualian terdokumentasi
  sejak Fase 1).

## Bagian 1 — Hunt super deep

Setiap fix disertai tes regresi yang terbukti GAGAL terhadap kode pra-fix
(revert manual; salinan fix di `/tmp/hb*-fix/` — TIDAK tahan restart,
jangan andalkan sebagai arsip).

### Gelombang 1-A — codec + store (20 temuan, `test/codec-hunt.test.mjs`)

| # | Severity | Berkas / situs | Temuan → fix |
|---|---|---|---|
| A1 | CRITICAL | `src/kernel/codec/encode.ts` (AD_JID) | JID ber-device dengan server tak terpetakan ditulis ulang senyap menjadi domain PN → kini bentuk string mentah bila `serverForDomainType(domainType) !== server` |
| A2 | HIGH | `src/kernel/codec/encode.ts` | Device >255 terpotong `& 0xff` → ditolak terstruktur |
| A3 | HIGH | `src/kernel/codec/decode.ts` (AD_JID) | DomainType tak dikenal diterima → kini hanya 0/1/128/129 sah (`codec/invalid-domain-type`) |
| A4 | HIGH | `src/kernel/codec/encode.ts` | Ukuran list >65535 terpotong ke header LIST_16 → `codec/list-too-large` |
| A5 | HIGH | `src/kernel/codec/encode.ts` | Anak node tak sah dibuang senyap via `.filter` → `codec/invalid-node` |
| A6–A12 | MEDIUM/LOW | codec | Attrs non-plain-record (`codec/invalid-attrs`); `decodeNode` non-Uint8Array TypeError mentah (`codec/invalid-frame`); nibble 15/pad tak terverifikasi (`codec/invalid-nibble`/`invalid-hex`); FB_JID server kosong (`codec/invalid-fb-jid`); trailing bytes (`codec/trailing-bytes`); `formatJid` tanpa validasi (`codec/invalid-jid`, device 0..65535 → `codec/invalid-jid-device`); `parseJid` device digit raksasa bocor 1e+21 (kini wajib safe integer) |
| A13–A20 | MEDIUM/LOW | `src/store/bounded-map.ts` | Konstruktur Error mentah → `ConfigError config/invalid-max-entries`; opsi null → `config/invalid-options`; ttlMs tak divalidasi → `config/invalid-ttl`; `now` non-fungsi → `config/invalid-clock`; `set()` mengeviki entri hidup menggantikan yang kedaluwarsa (kini pruneExpired di set); `has()` false untuk nilai `undefined`; opsi ditahan by-reference (kini snapshot); `delete()` true untuk entri kedaluwarsa |

Kandidat gugur tercatat: klaim panjang wire raksasa sudah aman, guard
kedalaman/inflate sudah ada, buang nilai atribut non-string = spec §6.1.

### Gelombang 1-B — transport + session (`test/session-hunt.test.mjs`, 42 tes)

Worker selesai tanpa laporan akhir; pekerjaan lengkap di pohon dan
direkonstruksi koordinator dari tes. Sorotan: sanitasi opsi hostile
`backoffDelay`; `ReconnectTimer` selamat dari callback melempar +
semantik schedule-sesudah-stop; `WsTransport` (URL invalid →
`TransportError`, timeout/keepalive NaN, isolasi handler data/close yang
melempar, error soket pasca-open → `TransportError`, dispose saat connect
menolak promise pending, connect saat closing → bad-state, reconnect
retry sesudah connect gagal); `verifyCertChain` menolak sertifikat
kedaluwarsa leaf+intermediate (`session/cert-expired`, jam dapat
diinjeksi); `TransportCipher` menolak wrap penghitung kirim/terima +
penghitung awal di luar rentang (`session/bad-counter`); disiplin keadaan
`NoiseInitiator`/`NoiseResponder` (penerbangan berurutan/berulang ditolak
terstruktur); `counterIv` menolak di luar uint32; wrapper AES-GCM menolak
panjang key/IV buruk; `hkdfSha256` menolak panjang keluaran di luar
rentang; `x25519SharedSecret` membungkus kegagalan low-order key;
`normalizeCredentials` menolak `me.name` non-string + `accountDetails`
kebesaran + field kunci hilang; `readProtoFields` menolak nomor field di
atas maksimum protobuf; `ProtoWriter.bytesField` kebesaran; dekoder
`ClientPayload`/`CertDetails` menolak wire type salah.

### Gelombang 1-C — bus + identity + host (12 temuan, `test/platform-hunt.test.mjs`)

15 tes "fix:" terbukti GAGAL di kode pra-fix; 7 "verified:" lulus di
kedua versi. `bus.ts` BERSIH — semua titik audit terverifikasi benar dan
dipin tes.

| # | Severity | Berkas / situs | Temuan → fix |
|---|---|---|---|
| C1 | HIGH | `src/services/host.ts` `register()` | **Temuan parent (sudah terverifikasi parent dari bacaan langsung):** Error mentah → `ConfigError('duplicate-service')` = `config/duplicate-service` |
| C2 | MEDIUM | `src/services/host.ts` `register()` | Validasi bentuk register → `invalid-service` |
| C3 | HIGH | `src/services/host.ts` `startAll()` | Pemanggilan kedua me-restart layanan yang jalan → lewati yang sudah started |
| C4 | MEDIUM | `src/services/host.ts` `startAll()` | `startAll()` konkuren bergabung ke satu run |
| C5 | MEDIUM | `src/services/host.ts` | Registrasi terlambat = pending sampai `startAll()` berikut; run berjalan memakai snapshot |
| C6 | HIGH | `src/kernel/identity/identity.ts` `resolveOutboundAddress` | Input rusak TypeError mentah → `KernelError identity/invalid-outbound-input` |
| C7 | HIGH | `src/kernel/identity/identity.ts` | Spec pipa Bagian 9: PN-only tanpa PN diketahui kini `held: true` pada keputusan + opsi eksplisit `allowLidWhenPnUnknown` (field `held` BARU pada `OutboundAddressDecision`) |
| C8 | MEDIUM | `src/kernel/identity/identity.ts` | Sanitasi batas IdentityMap → `ConfigError config/invalid-max-entries` |
| C9 | LOW | `src/kernel/identity/identity.ts` | Default batas 10.000 → **100.000** sesuai resource-budget |
| C10 | MEDIUM | `src/kernel/identity/identity.ts` `link()` | Validasi jenis alamat → `identity/invalid-link` |
| C11 | HIGH | `src/kernel/identity/identity.ts` `link()` | Re-link menghapus pemetaan basi arah sebaliknya |
| C12 | MEDIUM | `src/kernel/identity/identity.ts` | Lookup memverifikasi konsistensi arah balik (eviksi independen dua BoundedMap) |

### Temuan heartbeat HB-513–HB-525 (sudah difile di ledger oleh parent — langsung perbaiki, jangan file ulang)

| HB | Sev | Berkas / situs (lokasi pra-fix seperti dilaporkan probe) | Fix + tes regresi |
|---|---|---|---|
| 513 | LOW | `src/kernel/session/proto.ts` `varint()` | `BigInt(Math.trunc(value))` tanpa validasi: `varint(NaN)`/`Infinity` → RangeError mentah; `varint(1.5)` diam-diam menulis 1. Kini validasi finite + integer dengan `SessionError` terstruktur; cap bigint 2⁶⁴−1; nomor field 1..2²⁹−1 di `tag()` + perbaikan overflow bit-shift. 3 tes di `test/session-hunt.test.mjs`. |
| 514 | LOW | `src/services/host.ts` `disposeAll()` | `disposeAll()` tanpa guard: service yang start-nya selesai sesudah dispose dimulai jalan tapi tak pernah di-dispose (`runningCount=1`, `disposed=false`). Kini guard join/generasi: `disposeAll` menaikkan generasi + bergabung bila konkuren; service yang start-nya selesai sesudah dispose dimulai di-dispose sendiri; `startAll` menunggu dispose yang sedang berjalan. 3 tes di `test/platform-hunt.test.mjs` (2 gagal pra-fix; 1 karakterisasi join). |
| 515 | MEDIUM | `src/kernel/session/noise.ts` `FrameReassembler.push`; `src/client/client.ts` `onTransportData` | Header oversize (>10 MiB) melempar `session/frame-too-large` TETAPI `pending` tetap menahan header buruk itu — tiap push berikutnya melempar lagi dan `pending` tumbuh tanpa batas; `onTransportData` hanya `rejectFrameWaiter` lalu `return` tanpa menutup transport — sesi mengklaim hidup, echo tak pernah tiba. Kini header oversize dibuang sebelum throw (`bufferedBytes` kembali 0) dan `onTransportData` menutup transport seperti jalur dekripsi gagal. 3 tes (1 session-hunt + 2 client). |
| 516 | MEDIUM | `src/kernel/session/pairing.ts` + `src/client/client.ts` `transition()`/`doConnect` | `transition()` MENGABAIKAN `attemptsExhausted` dari dispatch; tidak ada call-site `dispatch('attempts-exhausted')` di `src/`; catch `doConnect` menjadwalkan reconnect tanpa syarat — probe: 345 event reconnecting dalam ~600 ms, `failedEver=false`. Kini `transition()` membaca `attemptsExhausted` dan dispatch `attempts-exhausted` → `failed`; penjadwalan berhenti saat anggaran habis (termasuk jalur `retry`); `Client.resetPairing()` — satu-satunya jalan keluar eksplisit dari `failed`. Tes: transport selalu gagal → tepat 5 panggilan factory, ≤10 event reconnecting, lalu diam 200 ms; reset → connect sukses → drop → reconnect jalan lagi. **Diverifikasi parent lewat probe run-1427: BUDGET-ENFORCED** — `factoryCalls=5`, state akhir `failed`, jejak `recovering->failed:attempts-exhausted`. |
| 517 | HIGH (keamanan) | `src/signal/engine-provider.ts` `encodeDistribution`; `src/services/messages.ts` `sendGroupDistribution` (:378-390) | Distribusi sender-key grup dikirim PLAINTEXT (JSON `{v:1, keyId, iteration, chainKey: base64, signingPublicKey: base64}` sebagai isi `<enc v=2 type=skmsg>`) — provider asing membuktikan dekripsi ciphertext grup hanya bermodal stanza itu; E2EE grup jebol terhadap server. Faset 2: `processGroupDistribution` menimpa state tanpa syarat + sender dari atribut `participant` tanpa verifikasi (DoS). Fix: distribusi dikirim terenkripsi 1:1 per anggota via sesi terautentikasi (`groupMembers` wajib — tanpa anggota → `messages/group-members-required`); `processGroupDistribution` menolak keyId sama + signing key berbeda (`signal/distribution-mismatch`) dan iterasi di belakang chain tersimpan (`signal/distribution-stale`); keyId berbeda = rotasi (diterima); distribusi plaintext masuk DITOLAK (`messages/plaintext-distribution-rejected`); distribusi yang dikirim adalah snapshot saat rantai dibuat (iterasi 0) — `SenderKeyState.distributionMessage` disalin di store; record pengiriman dikunci keyId (cap 1000 grup, eviksi oldest-first). 7 tes (provider mismatch/stale/rotasi/re-delivery + messages: penolakan plaintext, kerahasiaan wire, tanpa-anggota). Semua 7 GAGAL pra-fix. |
| 518 | MEDIUM | `src/services/messages.ts` `sendOnce`/`sendWithRetry`/`sendGroupDistribution` | Distribusi yang gagal terkirim tidak pernah dikirim ulang: `sendGroupDistribution` menyimpan state dulu baru `sendNode` (melempar `not-open` bila sesi tidak terbuka); retry kirim berikutnya sukses karena state sudah ada — distribusi tak pernah dicoba lagi; pesan grup kedua pun tak memicu kirim-ulang (blackout permanen). Fix: anggaran retry distribusi sendiri (`MAX_DISTRIBUTION_ATTEMPTS = 3`, backoff 100·2ⁿ) + pelacak `distributionDelivered` (anggota yang sudah terkirim dilewati, yang gagal dicoba lagi di kirim berikutnya) + handler retry-receipt inbound (stanza `receipt` `type: 'retry'` — bentuk v3-defined, wire shape BELUM terverifikasi; hanya dihormati bila peminta ada di `distributionDelivered`; gagal → event `messages.distribution-failed`). Tes: retry distribusi (`failNextSends=1`) + retry-receipt (non-member diabaikan, member mendapat kirim ulang distribusi saja, lalu B mendekripsi). |
| 519 | MEDIUM | `src/services/appstate.ts` `buildPatchNode`/`applyPatch` (:302) | Patch yang gagal terkirim tetap memajukan versi + LT-hash lokal tanpa rollback: `buildPatchNode` memutasi state SEBELUM `port.query`; kegagalan transport maupun iq error server tetap meninggalkan base version '1' (server hanya melihat v0); `buildPatchNode` publik mengonsumsi versi tanpa kiriman. Fix: `computePatch` bekerja pada salinan dan mengembalikan `{node, nextState}`; `buildPatchNode` hanya preview; `applyPatch` mengantre per koleksi + `applyPatchOnce` commit HANYA bila server menerima; `collectionState()` + `resyncCollection()` sebagai jalur resync snapshot. 5 tes di domains (P1a/P1c transport/iq error, P1b build 2×, sekuensial 0→1, resync 1→7→8 + input invalid). Semua 5 GAGAL pra-fix. |
| 520 | LOW | `src/services/newsletter.ts:231` `reactToMessage`; `src/services/calls.ts:62` `rejectCall` | Keduanya memanggil `port.query` langsung tanpa memeriksa hasil — iq error 404 dari server tetap RESOLVE (reaksi hilang diam-diam; panggilan "ditolak" terus berdering). Fix: keduanya kini memvalidasi jawaban via **`assertIqOk`** → iq error melempar `iq/error`. Catatan: `requireIqResult` TIDAK dipakai — kedua stanza bukan iq (`<message>` reaction / `<call>` reject), jadi cek bentuk iq akan salah menolak jawaban sukses; `assertIqOk` adalah validasi error yang sama tanpa tuntutan bentuk. `AntiTeleGuard.handleCallNode` menunggu `rejectCall` SEBELUM emit `call.rejected`. 2 tes di domains (404 → `iq/error` untuk keduanya + sukses tetap resolve). |
| 521 | LOW | `src/services/chats.ts` `favoritesPatch` | Writer dibangun dari `jids.slice(0, 256)` tetapi emit `chats.update` memakai `jids` UTUH — 300 jid → wire 256 entri, event 300 entri (pemotongan diam-diam). Fix dipilih: **batching per 256** (dari 3 opsi: emit-hanya-terkirim / tolak >256 / batching) — niat pemanggil terpenuhi penuh tanpa silent loss; konstanta `MAX_FAVORITES_PER_PATCH = 256`; satu emit per batch yang benar-benar terkirim; batch gagal di tengah → error propagates dengan batch sebelumnya sudah ter-emit (partial success observable). 1 tes di domains (300 jid → 2 patch; wire ter-decode 256+44; emit 256+44). |
| 522 | MEDIUM (keamanan) | `src/services/media.ts` `downloadMedia` | `request.url` dipakai verbatim (tanpa cek skema/host); `mediaHost` dipakai verbatim untuk `directPath`; `arrayBuffer()` tanpa batas — regresi kelas yang sudah FIXED di 2.x (allowlist host + fallback `mmg.whatsapp.net`). Fix: `resolveDownloadUrl` — url path wajib `https:` + host allowlist (`.whatsapp.net`/`.fbcdn.net` + domain telanjang; trik sufiks `evilwhatsapp.net` ditolak; malformed → `service/invalid-request`); `mediaHost` asing + directPath → fallback `mmg.whatsapp.net`; directPath wajib diawali `/` + tanpa segmen `..`; cap unduhan 256 MiB bawaan (opsi `maxDownloadBytes`, diperketat batas server bila ada); `readBoundedBody` baca streaming chunk-by-chunk + `reader.cancel()` saat cap terlampaui (`service/media-too-large`); fallback `arrayBuffer()` ikut dicek panjangnya. 3 tes di domains (tolak http loopback/foreign https/sufiks/malformed SEBELUM fetch; fallback URL; abort mid-stream). Semua 3 GAGAL pra-fix. |
| 523 | LOW | `src/services/message-proto.ts` `writeMediaCore` (:764) | `mediaKey` lolos tanpa `exactLength` — kunci 16 byte terkirim dan round-trip kembali len 16, padahal `downloadMedia` menolak kunci ≠32 (asimetri encode/decode; header berkas mengklaim semua input malformed ditolak di batas ini). Fix satu baris: `optBytes(media.mediaKey, 'media.mediaKey', 32)`. 1 tes di content (16/33 byte ditolak `content/invalid-bytes`; jalur relay via proto wire tangan). GAGAL pra-fix. |
| 524 | LOW | `src/client/client.ts` `pending` + `src/store/bounded-map.ts` | Eviksi `BoundedMap` query pending diam-diam: `set` ke-1001 meng-eviksi tanpa hook — timer tak di-clear, promise tak di-settle, `pendingIds` tetap memegang id → (1) `routeNode` melihat gate true + entri undefined → `return` SEBELUM handler (respons ditelan); (2) query baru id sama → `session/duplicate-query-id` palsu. Fix: hook `onEvict` pada `BoundedMap` (generik `K, V`; validasi `config/invalid-eviction-hook`; hanya eviksi kapasitas; hook melempar ditelan); `pending` memakai hook — query tereviksi di-reject `session/query-evicted` + timer di-clear + id dihapus; `routeNode` fall-through ke handler bila id gate tak punya entri hidup (defense-in-depth). 4 tes (3 codec-hunt + 1 client, 1001 query). Semua 4 GAGAL pra-fix. **Diverifikasi parent lewat probe run-1427 yang dijalankan ulang: DEFECT SUDAH TIDAK TERBUKTI** — respons id tereviksi REJECTED `session/query-evicted` + `iqHandlerCalls=1`; query baru DITERIMA; kontrol live `q-1000` RESOLVED. |
| 525 | LOW-MEDIUM | `src/client/client.ts` `onEncryptedFrame` (:738-754), `onTransportData` (:694-713), `onTransportClosed` (:798-829) | Kegagalan dekripsi/framing menutup transport dari dalam → close "expected" menjepit sesi mati: `WsTransport.close()` menyetel `closeExpected = true` SEBELUM menutup socket, jadi close handler menghitung `unexpected: false`; `onTransportClosed` early-return SEBELUM `rejectAllPending` dan SEBELUM penjadwalan reconnect — padahal komentar kedua situs pemicu menjanjikan recovery semantics. Probe: 1 frame ciphertext acak 48 byte + 1 query pending → `closes=[{unexpected:false, code:1000}]`, `connectCount` tetap 1, state tetap `registered`, query menggantung sampai timeout-nya sendiri (`session/query-timeout`, menyesatkan), nol reconnect otomatis; kontrol `transport.drop()` (unexpected) langsung reject + reconnect. Fix: flag internal `failureClose` — disetel kedua situs pemicu sebelum `transport.close()`; `onTransportClosed` membacanya (read-and-clear; juga di-clear saat percobaan connect baru, agar close event yang tak pernah tiba tak meracuni transport berikutnya) dan memperlakukan close itu sebagai `unexpected: true`: event `close` melaporkannya demikian, query pending di-reject `session/transport-closed` seketika, reconnect dijadwalkan seperti drop tak terduga; `end()` tetap menang (flag diabaikan bila `ended`). 2 tes di `test/client.test.mjs` (dekripsi: frame ciphertext acak 48 byte; framing: header oversize HB-515 + asersi pemulihan). Keduanya terbukti GAGAL di kode pra-fix (tepat 2/18 gagal; 16 lainnya lulus). |

Penutupan formal HB-516 dan HB-524 tetap wewenang sesi utama setelah
handoff koordinator, bukan heartbeat — tapi fix keduanya sudah terbukti
di pohon lewat probe parent.

## Bagian 2 — Alokasi fitur penuh agar connect total

### (a) Jalur koneksi + PairingMachine + fasad klien

- `src/kernel/session/pairing.ts`: `PAIRING_STATES` tepat 10 sesuai spec
  (idle, connecting, handshake, awaiting-scan, awaiting-code, validating,
  registered, failed, recovering, **closed**); event baru `close`,
  `challenge-reissued`, `handshake-done-code` (terpisah karena
  `handshake-done` terikat awaiting-scan); tepi: `close` dari semua
  keadaan kecuali closed, closed terminal, `failed --retry--> recovering`,
  self-loop terbit-ulang di awaiting-scan/awaiting-code,
  `handshake --handshake-done-code--> awaiting-code`,
  `handshake --validation-ok--> registered`.
- `src/client/payload.ts`: `composeClientPayload(creds, options)` —
  username hanya dari bagian murni-digit `creds.me.id` (selain itu field
  dihilangkan), passive bawaan false, appVersion/platform/webSubPlatform
  HANYA dari options eksplisit, angka disanitasi rentang (`SessionError`).
- `src/client/client.ts`: `createClient` — method `supplyChallenge(challenge)`
  + `completePairing(rawCreds)` pada Client (bukan callback registration).
  `completePairing`: hanya sah di awaiting-\*/validating → validating →
  normalize → snapshot+save CredsStore → **baru** emit `creds` → validation-ok
  → registered; gagal save tetap di validating + `SessionError creds-save-failed`.
  **Payload event `creds` = `PublicCredentialsView`** (kunci publik + metadata
  saja, TANPA kunci privat — invarian spec Bagian 11). Options:
  `pairingMode?: 'scan'|'code'` (bawaan 'scan'), override akar sertifikat
  (`certRootPublicKey`/`certRootSerial`/`certNowSeconds`) untuk rig offline,
  `flushTimeoutMs` clamp 0..30000 (bawaan 5000) dipakai sebagai batas kuras
  `transport.close()` saat `end()`. Reconnect: putus tak terduga → pending
  ditolak, awaiting/validating lewat `transport-lost → recovering`,
  registered mempertahankan keadaan, `ReconnectTimer`+backoff, berhenti
  pada `end()`; `end()` idempoten, `dispose()` = `end()` + `bus.dispose()`;
  kegagalan `connect()` manual tetap melempar ke pemanggil tetapi reconnect
  latar (bawaan aktif) tetap dijadwalkan + event `connection: reconnecting`.
- **Kontrak SessionPort** (`src/client/client.ts:93-106`): `{ sendNode(node):
  void; query(node, timeoutMs?): Promise<BinaryNode>; onNode(tag, handler):
  () => void; state(): PairingState; readonly signal: SignalProvider;
  readonly identity: IdentityMap; creds(): Credentials | undefined }`.
  Query: BoundedMap batas 1000 + Set id cermin, id `v3q-<seq>`, timeout →
  `session/query-timeout`; sendNode belum open → `session/not-open`.
- Hutang: pemetaan stanza wire pairing sungguhan → port
  supplyChallenge/completePairing adalah hutang verifikasi; komposisi
  ClientPayload lengkap di luar 4 field tercatat adalah hutang Fase 2
  (susunan lengkap + nomor field `issuerSerial` — fakta tidak tercatat di
  spec/INVENTORY; JANGAN karang nilai).
- Tes: `test/client.test.mjs` 18 tes (termasuk HB-515/516/524/525).

### (b) SignalProvider nyata (libsignal)

- `libsignal@6.0.0` terpasang (`"libsignal": "^6.0.0"`), NOTICE ditambah
  entri libsignal GPL-3.0 + baris "Mesin Signal" di
  `spec/protocol-strings-audit.md` Bagian 4 diperbarui.
- `EngineSignalProvider` (`src/signal/engine-provider.ts`, kind `'engine'`)
  + `engine-api.ts` (tipe lokal sempit — `index.d.ts` paket tidak
  lengkap/salah di 2 tempat) + `signal-store.ts` (interface `SignalStore`)
  + `memory-store.ts` (`InMemorySignalStore`, berbatas, byte disalin
  in/out). Pemetaan: identity `keyhelper.generateIdentityKeyPair()` (pub
  33 byte prefiks 0x05), registrationId 0..0x3fff, `generatePreKey` per id,
  `generateSignedPreKey` (signature 64 byte), `SessionBuilder.initOutgoing`,
  `SessionCipher.encrypt` type 3=`pkmsg`, 1=`msg`,
  `SessionRecord.serialize()` (store menyimpan string JSON).
- **Grup: paket libsignal TIDAK punya API grup sama sekali** → sender-key
  diimplementasikan di `src/signal` di atas primitif curve/crypto mesin:
  rantai (message key = HMAC(chain,0x01), rantai berikut =
  HMAC(chain,0x02)), cache skipped-key berbatas 200, lompatan maks 1000,
  envelope JSON `v:1` rancangan v3. Kode error:
  `signal/invalid-peer-id`, `invalid-bundle`, `session-init-failed`,
  `decrypt-failed`, `no-sender-key`, `invalid-distribution`,
  `unsupported-kind` (skmsg di 1:1), `missing-signed-pre-key`. Format
  peerId: `name` atau `name.device` (name 1–64 char `[A-Za-z0-9_-]`,
  device integer 0–255, bawaan device 1), `parsePeerId` diekspor.
  `provider.ts` + `UnconnectedSignalProvider` TIDAK diubah.
- Tes: `test/signal-engine.test.mjs` 11 tes (round-trip 1:1 dua arah dua
  instance, grup dua arah, store pluggable, + regresi HB-517).
  Catatan: libsignal menulis log diagnostiknya sendiri ke console
  (perilaku dependensi, bukan kode pohon).

### (c) Layanan domain L5 (INVENTORY sebagai checklist)

- **Pesan + konten** (`src/services/message-proto.ts`, `content.ts`,
  `messages.ts`, `poll.ts`; `spec/content-catalog.md`): encoder/decoder
  protobuf minimal rancangan sendiri untuk **31 bentuk** (nomor field =
  FAKTA dari pohon lama, tanpa menyalin kode); `buildOutgoing`/
  `relayOutgoing` satu fungsi bersama generate↔relay (stempel `<biz>`/
  `messageSecret`, aturan tahan alamat `content/address-held`);
  `MessagesService` (kunci per-chat 30 dtk → `messages/lock-timeout`,
  urutan terima terkunci, dedup BoundedMap 10.000, MessageStore memori
  berbatas, retry 3× transient + dead-letter 500 teramati, readMessages).
  Fakta kunci: **messageSecret**: `Message.messageContextInfo` = field
  **35**; di dalamnya `messageSecret` = field **3**; **pollCreation**:
  `Message` field **64**; sub: encKey 1, name 2, options 3,
  selectableOptionsCount 4, contextInfo 5; Option: optionName 1,
  optionHash 2 (hex SHA-256 nama opsi); **interactive**: `Message`
  field **45**; sub: header 1, body 2, footer 3, nativeFlowMessage 6,
  carouselMessage 7, bloksWidget 8 (a2ui: uuid 1, data 2, type 3, fallback
  4), contextInfo 15; **senderKeyDistribution**: `Message` field **2**;
  sub: groupId 1, distribution bytes 2. Stanza kirim:
  `{message, attrs:{to,id,type}}`, node `enc{v:2,type:kind}`, node
  `biz{actual_actors:2,host_storage:2,privacy_mode_ts}` bila requiresBiz.
  **31/31 bentuk konten NYATA** (round-trip setara, teruji; vektor emas
  katalog terisi — 0 `PENDING`).
- **Poll manager NYATA** (`PollManager`): hash opsi = SHA-256 nama opsi,
  vote terakhir menang, ember unknown; **dekripsi vote NYATA**: sign =
  utf8(pollMsgId)‖utf8(creatorJid)‖utf8(voterJid)‖utf8('Poll Vote')‖0x01;
  key0 = HMAC-SHA256(kunci 32 byte nol, data pollEncKey); decKey =
  HMAC-SHA256(key0, sign); AAD = `pollMsgId\u0000voterJid`; AES-256-GCM
  tag 16 byte terakhir; `decryptVote` + cermin `encryptVote` teruji
  round-trip termasuk jalur terima penuh.
- **Domain** (`src/services/{iq,groups,chats,appstate,contacts,presence,
  newsletter,media,privacy,business,calls,unsupported}.ts`,
  `src/services/events-config.ts`; `test/domains.test.mjs` 32 tes):
  method = node iq via `port.query`, parse dengan guard, respons error →
  `KernelError 'iq/error'`, hasil kosong tak sah = error terstruktur.
  NYATA: IqClient; groups ±16; AppStatePatcher (encoder SyncData subset +
  MAC/LT-hash node:crypto; AppStateKeysProvider opsional — tanpa keys,
  method kirim melempar `service/requires-app-state-keys`); chats
  (chatModify + 8 pembungkus, keys-gated); contacts 7; presence 2;
  newsletter 13; media (fetch dapat diinjeksi, AES-256-CBC+HMAC, string
  info HKDF sebagai fakta wire, round-trip offline terbukti, MAC korup →
  `'service/media-mac-mismatch'`); privacy keluarga iq 9; business 8;
  calls rejectCall.
- **Event: 39 nama terdaftar; 8 di-emit kode** (`chats.update`,
  `presence.update`, `messages.upsert`, `messages.decrypt-failure`,
  `groups.update`, `blocklist.update`, `newsletter-participants.update`,
  `settings.update`); **31 nama+tipe tanpa pemancar** (history-sync,
  upsert chat/kontak/grup, receipt, dsb. — HUTANG). Di luar ke-39: event
  per-layanan yang di-emit (`call.rejected`, `messages.receipt-failed`,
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
  GraphQL/Meta AI 17, interop 25, akun terkelola 20, registrasi 20,
  transport Mex 1 — diverifikasi dari array sumber) + 3 method tema chat
  langsung + `UnconnectedSignalProvider` (11 method,
  `signal/not-connected`). Rekonsiliasi 1:1 terhadap ±282 method
  inventaris BELUM dilakukan baris-per-baris — laporkan apa adanya,
  jangan klaim paritas penuh.
- **Permukaan di luar jangkauan = method error-terstruktur eksplisit +
  tercatat di peta alokasi, BUKAN stub diam.** Pengkabelan ekspor publik:
  `src/services/index.ts` (semua modul Gelombang 4; satu tabrakan
  `ProductInput` diselesaikan dengan alias `ProductMessageInput`) +
  `export * as services` di `src/index.ts`.

### (d) Rig fake-server + E2E connect-total

`test/helpers/fake-server.mjs` diperluas (opsi `onStanza(node,
connection)` + `script(node, connection)`, return bertambah
`receivedNodes`, `connections[]` dengan `sendNode`/`close`, `sendNode`
rig-wide; kompatibel mundur terverifikasi) + `test/e2e.test.mjs` baru
(5 tes, offline loopback 127.0.0.1): (a) connect+handshake →
`awaiting-scan`, 1 koneksi, tanpa reconnect loop; (b) pairing via
`supplyChallenge`/`completePairing` → `registered`, event `creds` hanya
sesudah creds tersimpan; (c) kirim pesan 1:1 — peer `EngineSignalProvider`
kedua mendekripsi `pkmsg`, teks persis, ciphertext ≠ plaintext; (d)
terima pesan — rig kirim balasan `msg` → `onContent` klien → receipt tiba
di rig; (e) `end()` idempotent → `closed`, `sendNode` → `not-open`,
socket rig tertutup, 300 ms diam (nol stanza/koneksi baru). Koreksi
jujur: sesi rig-side baru terbentuk saat rig **mendekripsi** pkmsg
warm-up, bukan saat `processPeerBundle`.

### (e) Dokumen sesi

- `spec/content-catalog.md`: 0 `PENDING` tersisa (31/31 vektor emas terisi).
- `WORKLOG.md`: bagian Fase 2 (Gelombang 1–5, tabel HB-513–525, peta
  alokasi, hutang, hasil verifikasi akhir).
- `spec/ledger-coverage.md`: bagian "Disposisi Fase 2" (HB-513–525 + kelas
  hunt + alokasi layanan).
- `FASE2-REPORT.md`: berkas ini.

### Empat delta ekosistem (adjudikasi heartbeat run-1419/1421, parent-verified)

| Delta | Status | Bukti / catatan |
|---|---|---|
| **Chat favorites** | **NYATA** | `chatModificationToAppPatch` menangani `'favorites' in mod` → SyncActionValue.favoritesAction (index `['favorites']`, type `regular_low`, apiVersion 5, SET bila add else REMOVE); wrapper add/remove via `chatModify({ favorites: { jids, add}}, '')`; field proto FavoritesAction = 56. PERINGATAN: donor membawa fallback monetisasi diam-diam di 3 situs — JANGAN PORT dari donor; implementasi dari fakta protokol saja. |
| **Poll manager** | **NYATA** | Lihat (c) di atas — manajer lengkap + dekripsi vote nyata. |
| **Direct-chat theme** | **HUTANG** | `setDirectChatWallpaper` / `resetDirectChatWallpaper` / `setDirectChatColorScheme` — 3 method melempar `service/unsupported` alasan `'direct-chat theme wire shape unverified'`. Bentuk wire-nya bukan iq melainkan protocol message via pipa relay pesan; `SessionPort` v3 tidak mengekspos relay pesan; hasil relay "written/unconfirmed" menurut sumbernya. Bedakan dari tema grup. |
| **Anti-tele** | **NYATA** | `AntiTeleGuard` — auto-reject panggilan (rejectCall + rejectVideoCall default-ON) + auto-reply + cooldown 60 dtk; peta pemanggil BoundedMap 1000; event `call.rejected`. (HB-520: guard menunggu `rejectCall` sukses SEBELUM emit.) |

## Peta alokasi — NYATA vs error-terstruktur vs hutang

| Dimensi | NYATA | Error-terstruktur eksplisit | Hutang |
|---|---|---|---|
| Bentuk konten | **31/31** (round-trip + vektor emas) | — | — |
| Event (39 nama inventaris) | 8 di-emit kode | — | 31 nama+tipe tanpa pemancar |
| Opsi config (±46) | 45 bernama di `ClientConfigOptions` | — | 2 dikecualikan tercatat (`mobile`, `forkCompatHelpers`) |
| Method layanan | 85 async publik + 14 helper di 13 modul + fasad + `EngineSignalProvider` ~17 | 106 bernama (`service/unsupported`) + 3 tema chat langsung + `UnconnectedSignalProvider` 11 (`signal/not-connected`) | Rekonsiliasi 1:1 vs ±282 belum baris-per-baris |
| Delta ekosistem (4) | 3 (favorites, poll manager, anti-tele) | — | 1 (direct-chat theme) |
| Signal | identity, registrationId, prekey + signed prekey, 1:1 pkmsg/msg, sender-key grup | Operasi yang belum bisa jalan melempar `SignalError` terstruktur | — |
| App-state | Patcher + encoder + MAC/LT-hash | Keys-gated (`service/requires-app-state-keys`) tanpa keys | Keys belum dibawa creds v3; kompatibilitas byte LT-hash belum terverifikasi |
| Distribusi grup | Enkripsi 1:1 per anggota + retry + retry-receipt | `messages/group-members-required` tanpa anggota; `messages/plaintext-distribution-rejected` | Bentuk wire retry-receipt belum terverifikasi terhadap server; race kedatangan rapat SKDM + pesan grup (antrean terima per-chat akan menutupnya) |

## Hasil verifikasi akhir

- `npm run build` — 0 error (ESM + CJS + .d.cts).
- `npm test` — **246/246 tes runtime lulus** + cek resolusi tipe konsumen
  lulus + tes E2E rig connect-total lulus (5/5).
- Progres tes: 56 → 143 → 153 → 166 → 214 → 217 → 222 → 228 → 236 →
  240 → 244 → **246**.
- Hitungan tes per berkas: bus 6, client 18, codec-hunt 30, codec 16,
  consumer-esm 2, content 13, domains 32, e2e 5, messages 14,
  platform-hunt 25, platform 8, session-hunt 42, session 8,
  signal-engine 11, signal 11, transport 3, consumer-cjs 2.
- Grep kata terlarang — NIHIL di luar `node_modules`, kecuali baris
  warisan Fase 1 di `WORKLOG.md:149-150` (mendokumentasikan pola grep itu
  sendiri — pengecualian terdokumentasi sejak Fase 1).
- Verifikasi pra-fix: setiap tes regresi HB-513–525 dijalankan terhadap
  kode pra-fix (revert manual) dan terbukti GAGAL di sana — lalu fix
  dikembalikan dan suite hijau penuh.
- Tidak ada publish, push, remote, koneksi sungguhan, atau kredensial
  sungguhan selama sesi ini.

## Hutang tersisa (jujur, dengan alasan)

- **Susunan lengkap ClientPayload + nomor field `issuerSerial`** — fakta
  tidak tercatat di spec/INVENTORY; JANGAN karang nilai.
- **Bentuk wire retry-receipt** — v3-defined (stanza `receipt`
  `type: 'retry'`), belum terverifikasi terhadap server.
- **Direct-chat theme** — protocol message via pipa relay, bukan iq;
  `SessionPort` tidak mengekspos relay pesan.
- **App-state keys** — belum dibawa creds v3; semua method patch
  keys-gated (`service/requires-app-state-keys`).
- **Kompatibilitas byte LT-hash** — ekspansi MAC v3 belum terverifikasi
  terhadap server.
- **`updateCoverPhoto`** memakai directPath sebagai id (token/ts unggahan
  tidak dibawa); **`updateBlockStatus`** mengirim jid apa adanya
  (resolusi LID↔PN belum di-wire).
- **Race kedatangan distribusi grup**: SKDM + pesan grup yang tiba
  berurutan rapat dapat diproses konkuren sebelum commit distribusi
  mendarat — antrean terima per-chat akan menutupnya.
- **Event 31 nama tanpa pemancar**; pengisian 100% `spec/ledger-coverage.md`
  (252 baris + riwayat FIXED) tetap pekerjaan lanjutan.
- **Nama final produk** belum dipilih Aunu; codename `aunucore-v3` tetap
  dipakai; JANGAN karang nama final.
- **Rekonsiliasi 1:1 terhadap ±282 method inventaris** belum
  baris-per-baris — peta di atas memakai hitungan modul terverifikasi.
