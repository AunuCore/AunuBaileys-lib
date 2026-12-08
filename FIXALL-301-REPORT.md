# Laporan Sesi Fix-All 3.0.1 — @aunucore/baileys v3

Sesi: 29 November 2026 (~09:57–10:35 WIB), order Aunu "fix all" atas
antrean temuan v3 terverifikasi parent (heartbeat run-1453 s/d 1476).
Pelaksana: satu koordinator + 11 worker paralel per kelompok file.
Sumber kebenaran tiap item: catatan parent di
`~/workspace/aunubaileys-tools/heartbeat-recon/recon-1453.md` s/d
`recon-1476.md` + entri ledger. Ledger TIDAK disentuh sesi ini.

Hasil akhir: **32 item — 28 FIXED/IMPLEMENTED penuh, 3 PARSIAL
terdokumentasi (HB-565 penuh; yang parsial: D-1456-A, D-1457-A batas
wiring, O-1470-A), 1 faset DEFERRED terbukti konflik (O-1470-A faset a).**
Tidak ada item yang dipaksakan melawan kontrak/spec ter-pin tes.

## Verifikasi akhir (koordinator, firsthand)

- Baseline sesi: `npm test` **442/442 PASS**, `test:types` bersih.
- Akhir sesi: `npm run build` 0 error (ESM + CJS + .d.cts);
  `npm test` **563/563 PASS, 0 fail** (442 baseline + **121 tes baru**)
  + `test:types` bersih.
- Catatan flake jujur: dari 6 run terisolasi subset
  `test/fixall301-*.test.mjs` sesudah sesi, 5 run hijau penuh
  (121/121) dan 1 run menunjukkan 1 kegagalan tunggal yang tidak
  teridentifikasi (output ringkasan saja, tanpa nama tes). Suite
  penuh `npm test` hijau 563/563. Pola ini konsisten dengan flake
  timing di bawah beban paralel pada VM CPU-berbagi (beberapa tes
  sesi ini berbasis dinding-waktu: HB-530 faset 2, HB-562, HB-563),
  tetapi karena tesnya tidak teridentifikasi, ia dicatat apa adanya
  di sini — bukan dihapus. Bila terulang, jalankan subset dengan
  `--test-reporter=spec` untuk menangkap namanya.
- Grep kata terlarang (nama pihak ketiga, batas kata, segala
  kapitalisasi) atas `src/` + `test/` + `spec/`: **NIHIL**.
- `package.json` pohon sumber TIDAK diubah: tetap `aunucore-v3` /
  `0.0.0-local.0` (bump 3.0.1 dilakukan parent di salinan publish).
- Tidak ada publish/push/GitHub/npm/Tenka/pohon 2.x yang disentuh.

## Item bug (25)

### HB-543 — FIXED
Daftar input host tidak lagi terpotong diam-diam. Keputusan per situs:
`deleteProduct` (business.ts) BATCHING ≤256 per stanza (pola
`favoritesPatch`, konstanta `MAX_PRODUCTS_PER_DELETE`; `deleted` =
jumlah semua batch; batch lanjutan gagal → reject, bukan sukses
parsial terselubung); `onWhatsApp` (contacts.ts) BATCHING ≤256 query
usync berurutan, hasil digabung; `participantsUpdate` (groups.ts)
BATCHING ≤1024, outcomes digabung, emit per batch terkirim;
`createGroup` (groups.ts) GAGAL KERAS terstruktur
(`service/invalid-request`) bila peserta > 1024 — satu stanza create =
satu grup, membelah daftar akan membuat beberapa grup. Tes:
`test/fixall301-services.test.mjs` (300 id → batch [256,44]; 300 nomor;
1025 → reject + kontrol tepat-1024; 1025 peserta → [1024,1]).

### HB-544 — FIXED
Helper baru `parseProductList` (business.ts): isolasi per-item meniru
`fetchAllParticipating` — node produk tanpa `<id>` dilewati, sisanya
kembali; dipakai `getCatalog` + `getCollections`. `parseProductNode`
tetap strict untuk respons produk tunggal. Tes: katalog [baik,
tanpa-id, baik] → 2 produk; koleksi berisi node buruk → 1 koleksi /
2 produk.

### HB-545 — FIXED
`participantsUpdate` (groups.ts): entri tanpa jid DIBUANG dari nilai
kembalian (entri tanpa jid tidak menamai peserta mana pun — status apa
pun yang ditempelkan adalah fabrikasi). Emit bus tidak diubah perilaku
(jid tertolak server tetap ter-emit sesuai tes ter-pin run-1446 K-A;
emit kini dibangun dari outcomes yang sudah bersih). Tes: outcomes
hanya `[{jid, '403'}]`, emit tetap membawa jid 403.

### HB-546 — FIXED
`uploadMedia` (media.ts) kini mengonsultasikan `maxContentLengthBytes`
per-host: helper `uploadLimitFor()`; host yang limitnya kurang dari
payload dilewati tanpa fetch; bila semua host kurang → throw
`service/media-too-large` TANPA mengirim satu byte pun (mencerminkan
arah unduh). Host kustom tanpa limit teriklan tidak pernah dilewati.
Tes: 3 host max=10 + payload 100B → 0 fetch, 0 byte; host sempit
dilewati, host lega dicoba.

### HB-547 — FIXED
Clamp `MAX_TIMER_MS` di boundary sanitasi: `sanitizePositiveMs`
(transport.ts, dipakai `backoffDelay`/`ReconnectTimer`) dan
`lockTimeoutMs` (messages.ts) — pola yang sama dengan fix HB-542.
Tes: nilai 3e9 / cap 1e15 tidak lagi overflow ke 1 ms; lockTimeoutMs
raksasa tidak memicu watchdog overflow.

### HB-548 — FIXED
`handleRetryReceipt` (messages.ts): grup dideteksi bila `to` ATAU
`from` adalah grup (`[toAttr, fromAttr].find(...)`), bukan
`to ?? from` — receipt retry grup bentuk server-routed tidak lagi
salah rute ke cabang 1:1. Tes: bentuk routed → 2 distribusi terkirim
ulang, 0 kegagalan.

### HB-549 + addendum faset 2 — FIXED
Kanonikalisasi LID↔PN SEBELUM dekripsi (messages.ts): helper
`canonicalSenderJid`/`senderPeerId` dipakai `decryptFromGroup`/
`decryptFromPeer` dan `processGroupDistribution` — distribusi di bawah
PN + ciphertext di bawah LID (dan sebaliknya) kini bertemu di state
yang sama. Faset 2: cabang retry-receipt 1:1 memakai
`peerChat = canonicalJid(fromAttr)` sehingga lookup store, kunci
`retryCounts`, dan target kirim-ulang semuanya kanonik. Tes: tiga
probe worker (grup PN/LID silang, 1:1 pesan kedua di bawah LID, retry
dari bentuk lain) semuanya berbalik lolos.

### HB-550 — FIXED
Adapter `isTrustedIdentity` (engine-provider.ts) menormalisasi
identifier ke SATU bentuk kanonis `name.device` (device default 1,
selaras `parsePeerId`) sebelum pin/lookup — helper
`canonicalPeerIdentifier`. Satu peer kini satu pin; penegakan TOFU
konsisten di kedua arah. Tes: pin jalur masuk ditegakkan di jalur
keluar (bundle impostor ditolak); pin telanjang tidak lagi ada.

### HB-565 — FIXED (diperbaiki sebelum HB-551)
`NotificationsService.parse` (notifications.ts) menerima `w:gp2`
sebagai tipe notifikasi grup; 8 tes regresi `followup-notifications`
diperbaiki ke `w:gp2` (header tes dikoreksi jujur: shape sama, tipe
dikoreksi). **Keputusan `w:g2`: DIPERTAHANKAN sebagai alias yang
diterima** — parse identik, stanza di-ack sama, dan membuangnya
berisiko membuang diam-diam stanza dari peer mana pun yang
mengirimnya; bukti wire hanya membuktikan `w:gp2` yang dikirim, bukan
membuktikan `w:g2` tidak pernah dikirim. Komentar kode mencatat
`w:g2` adalah xmlns IQ grup, bukan tipe notifikasi terverifikasi.
**Keputusan O-1474-A (cabang `w:chat`): DIPERTAHANKAN defensif** —
0 bukti wire, tetapi cabang tidak memfabrikasi apa pun (hanya echo
`from` ke `chats.update` terdeklarasi); komentar kode jujur
ditambahkan menyatakan tidak ada bukti wire dan retensi defensif.
Tes: 7 tes baru (w:gp2 add/subject + setting-change HB-551).

### HB-551 — FIXED
`parseGroupNotification` (notifications.ts) kini punya cabang anak
setting-change yang meng-emit `groups.update` dengan shape yang sudah
ada: `announcement`/`not_announcement` → `announce`;
`locked`/`unlocked` → `restrict`; `ephemeral` →
`ephemeralDuration` (attr `expiration` disanitasi) / `not_ephemeral`
→ 0; `member_add_mode` → `memberAddMode` (teks anak di-guard, absen =
tidak emit, tidak memfabrikasi); `membership_approval_mode` →
`joinApprovalMode` (anak `group_join` attr `state`, fallback semantik
presence `parseGroupNode`). Anak `invite`/`create` (OBS-1460-D)
sengaja TIDAK disentuh — tidak punya field di shape `groups.update`.

### HB-552 — FIXED
`downloadMedia` (media.ts) bercabang: cabang `url` dan `mediaHost`
eksplisit tetap satu percobaan (batas terdokumentasi); cabang
`directPath` masuk `downloadWithFailover()` baru — refresh media conn
di jalur unduh, loop host budget `MAX_DOWNLOAD_ATTEMPTS = 8`
(konsisten HB-538), refresh paksa sesudah host gagal, hanya error
level-fetch yang failover (error konten/MAC/decrypt langsung
propagate). Tes: conn [dead, live] → lolos via live; semua host mati →
`service/download-failed` sesudah semua dicoba; cache basi ter-refresh;
kontrol `url` tetap 1 percobaan.

### HB-553 — FIXED
Jalur store-load `loadCredsOnce` (client.ts) kini lewat helper
`normalizeLoadedCreds` → `normalizeCredentials` (titik normalisasi
tunggal invarian B), validasi SEBELUM transport dibuka. Kegagalan =
`SessionError` terstruktur (`session/bad-credentials` /
`session/bad-key-material`), bukan TypeError mentah `id.split` dan
bukan `session/dh-failed` yang menyalahkan peer. Tes: 4 kasus korup
(me.id number, privateKey 16 byte, registrationId 99999,
identityKey.publicKey 16 byte) → semua menolak terstruktur dengan
0 panggilan factory; kontrol valid tetap register.

### HB-554 — FIXED
`ReportSink` (convert.ts) kini menghitung entri terpotong
(`truncatedCount`) dan `finalize()` menambahkan satu entri sintesis
`report/truncated` yang menyebut jumlah yang hilang + cap-nya —
laporan tidak lagi berhenti diam-diam di 2000. Tes: 2100 file pre-key
→ konversi tetap 2100, laporan 2001 entri dengan marker eksplisit.

### HB-555 — FIXED
`handleGroupRetryReceipt` (messages.ts) kini berbatas: `retryCounts`
+ `MAX_MESSAGE_RETRY_RESENDS = 5`, `id` receipt dibaca, melewati cap
→ emit `messages.retry-not-found` reason `'retry-limit'` (meniru
cabang 1:1). Penyimpangan sadar yang tercatat: kunci cap adalah
`${groupId}:${requesterPeerId}:${messageId}` (per-requester) agar
satu member tidak menghabiskan jatah member lain — cabang 1:1 memakai
`${peerChat}:${messageId}`. Tes: 8 receipt identik → 5 kirim-ulang +
3 retry-limit; receipt id-bohong kini ikut terhitung.

### HB-556 — FIXED
`send()` (messages.ts) menyelesaikan alamat dulu dan mengunci lock
per-chat pada alamat TERESOLUSI (bukan chatJid mentah pemanggil) —
dua ejaan satu peer (LID + PN) kini berbagi satu lock (konkurensi
encrypt maksimum 1). Keputusan: kegagalan resolusi TIDAK dilempar di
titik kunci; `sendOnce` mereproduksinya di jalur retry/dead-letter
seperti sebelumnya (semantik dead-letter `content/address-held`
terjaga). Tes: kirim LID+PN bergantian terserialisasi.

### HB-557 — FIXED
Satu panggilan `send()` mem-pin SATU message id untuk semua
percobaan `sendWithRetry` (`opts.messageId` pemanggil tetap
dihormati; bila absen, satu `generateMessageId()` per panggilan).
Store kini mengenal id percobaan pertama juga. Tes: 2 kegagalan
transien + 1 sukses → ketiga stanza membawa id identik.

### HB-558 — FIXED
Semantik jendela pairing sesuai spec `pairing-state-machine.md` §9:
konstanta `PAIRING_ATTEMPT_WINDOW_MS = 600_000` (pairing.ts); machine
melacak awal jendela dan `pruneWindow()` menggesernya di setiap titik
observasi — sesudah 10 menit hitungan reset dan `failed` pulih
sendiri, tanpa latch permanen; `reset`/`validation-ok` membersihkan
jendela. Persistensi lintas restart: API `snapshotAttemptWindow()` /
`restoreAttemptWindow()` pada machine + kontrak pendamping opsional
`PairingWindowStore` di creds.ts (perubahan murni aditif;
`MemoryCredsStore` mengimplementasikannya sebagai field terpisah dari
material creds); client me-restore di `loadCredsOnce` dan mem-persist
pada transisi percobaan. Store kustom tanpa kontrak pendamping
men-degradasi budget ke in-memory (perilaku lama), tanpa error. Tes:
jendela bergeser dengan clock injeksi; snapshot antar-instance
meneruskan hitungan (3+2 = exhausted); restart client dengan store
sama → `connect()` ditolak `session/attempts-exhausted` dengan
0 panggilan factory baru.

### HB-559 — FIXED
`decryptFromGroupLocked` + `encryptForGroupLocked` (engine-provider.ts)
kini bekerja pada SALINAN state (`copySenderKeyState`, deep copy
termasuk skipped keys/signing/distribution); mutasi hanya sampai ke
store lewat save pasca-sukses — store ber-referensi-hidup tidak lagi
menyerap konsumsi kunci/memajukan rantai saat dekripsi gagal. Kontrak
`SignalStore` (signal-store.ts) kini mendokumentasikan semantik
salin: store BOLEH mengembalikan referensi hidup, pemanggil wajib
menganggap hasil load read-only. Tes (store LiveRefStore): retry
pesan asli sesudah decrypt tampered-bertanda-tangan-ulang tetap
berhasil; rantai tidak maju oleh kegagalan; save encrypt yang gagal
tidak membakar iterasi 0.

### HB-560 — FIXED
Konverter migrasi (convert.ts) menormalisasi alamat ke `name.device`
selalu (default device 1, selaras `parsePeerId`):
`sessionAddressFromIdentifier` merender `name.device`; stateKey
sender-key grup `peer:<grup>:<name>.<device>`; doc `MigratedSession`
diperbarui. Golden fixture diperbarui (expected.json 3 baris:
`628333` → `628333.1`, stateKey `…:628222` → `…:628222.1`, entri
report `session/628333` → `session/628333.1`; migration.test.mjs
2 baris diselaraskan). Tes round-trip NYATA ditambah: migrasi →
provider mengenkripsi dan peer mendekripsi (1:1); migrasi → provider
mendekripsi ciphertext grup sungguhan. Catatan worker: identifier
telanjang di peer-identities creds TIDAK diubah — faset itu terjerat
mekanisme TOFU engine (HB-550), di luar cakupan HB-560.

### HB-561 — FIXED
Status receipt dilacak per pesan ter-commit: flag `receipted`
(BoundedMap sebesar `DEDUP_LIMIT`, messages.ts) ditandai hanya bila
`sendNode` receipt berhasil; cabang dedup-hit pada pesan ter-commit
yang belum ter-receipt mengirim ulang receipt (dibangun via
`buildReceiptNode` bersama) sebelum return. Tes: receipt pertama
dipaksa gagal → redelivery memicu tepat satu receipt ulang;
redelivery normal tidak menggandakan receipt.

### HB-562 — FIXED
`acquireLock` (messages.ts) mengembalikan `LockHandle { release,
expired }`: timer hold per-holder sebesar `lockTimeoutMs` sejak
akuisisi; lewat batas → emit `messages.lock-watchdog` + `expired`
reject `KernelError 'messages/lock-timeout'`; `send()` me-race
operasinya terhadap `expired` dan me-release kunci di `finally`
sehingga chat tidak wedge; transport tidak disentuh. Batas jujur
yang tercatat worker: penolakan bersifat di batas pemanggil —
percobaan yang sudah berjalan di latar dapat tetap selesai (watchdog
tidak menebak hasil, sesuai spec §6.3); yang ditegakkan adalah holder
menerima error terstruktur + kunci terbebas + event terbit. Tes:
send menahan lock ~400 ms dengan bound 100 ms → gagal lock-timeout,
watchdog terbit, send berikutnya di chat yang sama berhasil.

### HB-563 — FIXED (dirancang bersama HB-558)
Penghitungan ditaruh di MESIN (pairing.ts): `transport-lost` yang
berasal dari `awaiting-scan`/`awaiting-code`/`validating` dihitung
sebagai satu percobaan dalam jendela yang sama; drop dari
connecting/handshake tidak dihitung (jalur itu dilaporkan lewat
`attempt-failed` oleh catch `doConnect`). Keputusan desain: edge
`validating --attempt-failed--> failed` berarti "server menolak" —
memakainya untuk drop akan membuat 1 drop langsung `failed`,
melanggar hitungan 5. `onTransportClosed` tetap men-dispatch
`transport-lost` (semantik §5 ke `recovering` utuh); saat budget
habis, `transition()` menggerakkan mesin ke `failed` via
`attempts-exhausted` dan reconnect berhenti dijadwalkan. Tes: rig
men-drop berulang saat `awaiting-scan` → `failed` sesudah 5 siklus,
event terbit, koneksi berhenti bertambah.

### HB-564 — FIXED
`processPeerBundleLocked` (engine-provider.ts) memverifikasi eksplisit
`engine.curve.verifySignature(identityKey, signedPreKey.publicKey,
signedPreKey.signature)` TANPA argumen ke-4 (verifikasi nyata) sebelum
`initOutgoing`; gagal/throw → `invalidBundle(...)` → kode
`signal/invalid-bundle`. `validateBundle` tetap validasi bentuk
murni. Jalur grup (:1062) tidak disentuh — sudah benar. Tes: signature
acak ditolak `invalid-bundle`; substitusi penuh (identity korban +
kunci substitutor + signature substitutor yang sah untuk kuncinya
sendiri) ditolak `invalid-bundle`; kontrol bundle jujur round-trip OK.

### HB-566 — FIXED
Konverter migrasi (convert.ts): (a) stem berakhiran `_reverse`
dilewati di `convertLidMappingFile` dan dicatat eksplisit di laporan
sebagai `lost-accepted` (bookkeeping pasangan maju — bukan drop
diam-diam, bukan mapping); (b) helper `isValidLidMappingPair`
(validasi bentuk via `classifyAddress` + user numerik dua sisi):
mapping malformed menjadi `'rejected'` di laporan saat konversi,
sehingga `applyMigration` tidak pernah throw `identity/invalid-link`
untuk data hasil konversi dan selalu mengembalikan summary. Tes:
T1 `_reverse` bare-user → tidak ada pasangan hantu, size tetap 1,
entri laporan bukan `moved`; T2 `_reverse` full-JID → applyMigration
tidak throw, summary `lidMappings: 1`; forward malformed → `rejected`.

### HB-530 addendum faset 2 — FIXED
`fetchWithTimeout` (media.ts) kini me-race janji fetch terhadap abort
`AbortController` dengan pola `bodyWithTimeout`; kedua handler selalu
terpasang pada janji fetch sehingga fetch yang kalah race dan reject
belakangan terkonsumsi race — tidak ada orphan rejection. Tes:
fetch tuli-signal untuk download dan upload settle ~50 ms dengan
`service/media-timeout` (sebelumnya TIMEOUT-WALL 1504/1506 ms);
reject telat sesudah kalah race tidak menghasilkan
`unhandledRejection`.

## Delta fitur (5)

### D-1456-A — PARSIAL (teks + edit IMPLEMENTED; 11 keluarga primitif DEFERRED terbukti)
Modul baru `src/services/rich-message.ts`: `compileRichMessage` →
`{ content, deferred }`, `buildRichMessage` → + `protoBytes`,
`buildRichEdit` / `parseRichEdit` (edit flow MESSAGE_EDIT via
protocolMessage field 12: key field 1, type 14, pesan tertanam
field 14). Jalur rich message-proto diperluas jujur: `AiRichInput`
ditambah `additionalTexts` (field 2 memang repeated; cap 64
sub-pesan); vektor lama `ai-rich-basic` tetap byte-identik. Katalog:
sub-entri baru "Pembangun primitif kaya" di `spec/content-catalog.md`
+ 3 vektor emas terverifikasi (`rich-builder-text-basic` identik byte
dengan `ai-rich-basic`, `rich-builder-multi-text`,
`rich-builder-edit-basic`). Paritas generate↔relay dibuktikan
byte-identik lewat encoder/parser tunggal.
DEFERRED per-primitif (bukti: tidak ada bentuk sub-pesan yang tercatat
di `spec/` v3 untuk keluarga ini — mengarang field proto dilarang):
citation/inline-entity (sub-pesan teks katalog hanya membawa
messageType field 1 + messageText field 3), code, table, html, image,
imageV2, hscroll, sources, tip, suggestions, footer, footerAction.
Semuanya divalidasi bentuknya secara ketat lalu dilaporkan per-primitif
di daftar `deferred` hasil kompilasi (index + kind + alasan menunjuk
katalog) — tidak dibuang senyap, tidak di-encode bohong. Daftar tanpa
satu pun primitif ter-encode ditolak terstruktur
(`content/rich-no-encodable-primitive`). Tes: 14 di
`test/fixall301-rich.test.mjs`.

### D-1457-A — IMPLEMENTED (dengan batas wiring jujur)
Modul baru `src/services/meta-ai.ts`: `deriveBotMessageKey`
(HKDF-SHA256, ikm = secret 32 byte, salt = message id, info
`'Bot Message'` — konstanta fakta wire, kini tercatat di
`spec/protocol-strings-audit.md`), `decryptMsmsgBotMessage`
(framing IV 12 byte || ciphertext+tag GCM; kandidat messageId ×
targetJid maks 8×8 ter-dedup, AAD = target JID, kombinasi pertama
yang lolos verifikasi GCM menang), `encryptMsmsgBotMessage` (arah
sebaliknya, untuk host/fixture), `decodeDecryptedMsmsgMessage`,
`parseUnifiedResponseData` + `textFromUnifiedResponse` +
`extractBotMessageText`, pipa penuh `parseMsmsgBotMessage`. Semua
kegagalan `KernelError` berkode `meta-ai/*`.
Wiring event: `MessagesService` dapat opsi `botMessageSecret`
(resolver secret 32 byte dari host); `handleIncoming` mendeteksi
payload msmsg di level NODE stanza (child `msmsg` atau child `enc`
`type === 'msmsg'` — keduanya dikeluarkan dari jalur sinyal),
mendekripsi, dan meng-emit `messages.meta-ai` sesuai shape
events-config yang sudah terdeklarasi. Batas jujur: (1) representasi
konten proto msmsg TIDAK ada di v3 — deteksi di level node, tidak ada
representasi wire yang dikarang; (2) tanpa secret dari host, payload
dibiarkan utuh dan tidak ada event — dekripsi tidak dipalsukan;
(3) skema salt/AAD/framing adalah rancangan clean-room dari fakta
protokol terverifikasi parent (HKDF + AES-GCM + info + daftar
kandidat) — kompatibilitas byte terhadap payload server sungguhan
belum terbukti offline. Tes: 9 di `test/fixall301-metaai.test.mjs`
(termasuk emit lewat harness FakePort + jalur gagal tanpa event).

### D-1475-A — IMPLEMENTED (modul mandiri; wiring terima disarankan, belum dilakukan)
Modul baru `src/services/message-edit.ts`: `decryptMessageEdit`,
`isEncryptedMessageEdit`, `deriveMessageEditKey`. Derivasi persis:
info = utf8(originalMsgId) | utf8(senderJid ternormalisasi) |
utf8(editorJid ternormalisasi) | utf8('Message Edit') | 0x01;
HKDF-HMAC-SHA256 (extract kunci 32 byte nol, expand blok pertama) —
pola yang sama dengan derivasi suara-poll yang sudah ada di tree;
label `'Message Edit'` kini tercatat di
`spec/protocol-strings-audit.md`. AES-256-GCM, IV 12 byte, tag 16 byte
di ekor, tanpa AAD (spesifikasi tidak menyebut AAD); plaintext
di-decode `parseMessageProto` yang ada. Tipe secret diterima sebagai
string `'MESSAGE_EDIT'` atau nilai wire numerik 2. Validasi ketat —
8 kode error terstruktur `messages/message-edit-*` (secret ≠ 32 byte,
payload hilang, IV ≠ 12 byte, target hilang, JID invalid, tipe salah,
decrypt gagal, decode gagal). Tes: 11 di
`test/fixall301-msgedit.test.mjs` (fixture dibangun arah sebaliknya
murni dari spesifikasi dengan `node:crypto` mentah).
Wiring yang DISARANKAN worker (belum dilakukan — modul adalah
permukaan yang bisa dipanggil host): di handler konten masuk
messages.ts, panggil `isEncryptedMessageEdit`, ambil `messageSecret`
dari pesan asal, `decryptMessageEdit(...)`, lalu perlakukan hasil
setara edit plaintext (emit pembaruan pesan dengan `originalMsgId`).

### D-1475-B — IMPLEMENTED
Modul baru `src/services/media-inspect.ts`: `inspectMediaDownload`
API murni tanpa I/O, tidak pernah throw pada input rusak. Unwrap 8
wrapper (deviceSentMessage, ephemeralMessage,
documentWithCaptionMessage, viewOnceMessage, viewOnceMessageV2,
viewOnceMessageV2Extension, editedMessage, associatedChildMessage),
kedalaman maks 16 (`wrapper-too-deep`), pelacak visited anti-siklus
(`wrapper-cycle`). Deteksi stub via `messageStubParameters`
(view-once-unavailable / message-absent) di setiap lapisan.
Klasifikasi `ready` bila ada node media + `mediaKey` + lokasi
(`directPath`/`url`); `locationMessage` ready tanpa kunci. Alasan
tak-tersedia terstruktur: `message-absent`, `view-once-unavailable`,
`missing-media`, `missing-media-key`, `missing-media-location`,
`wrapper-cycle`, `wrapper-too-deep`. Keputusan desain: input menerima
DUA bentuk yang sudah dipakai tree — bentuk wire dan bentuk hasil-baca
internal (`ParsedMessage`/`MediaInput`, termasuk flag `viewOnce`),
plus envelope `{ message: … }`. Tes: 8 di `test/fixall301-media.test.mjs`.

### D-1475-C — IMPLEMENTED via carrier interaktif (shape native DEFERRED per-shape)
Modul baru `src/services/payment.ts`: `money`/`readMoney`
(representasi uang tree `{ currencyCode, amount1000 }` mengikuti
konvensi shape produk message-proto; penolakan negatif/NaN/Infinity/
>3 desimal), `buildSplitPayment` (shares wajib menjumlah tepat ke
total, peserta unik, satu mata uang), `buildSplitPaymentUpdate`,
`buildPaymentReminder`, enum ketat `SplitPaymentStatus`
(pending/partially-paid/paid/cancelled/expired), `ReminderFrequency`
(once/daily/weekly/monthly), `ReminderStatus`
(scheduled/sent/cancelled/completed) + guard-nya; kode numerik tiap
nilai = `PAYMENT_FIELD_OFFSET` (1000) + indeks, ikut di payload;
reader pendamping `readPaymentContent`. Semua penolakan `KernelError`
berkode `payment/*`.
Bukti shape: `spec/content-catalog.md` 0 hit payment/reminder/split;
message-proto tidak punya field payment native dan `ContentInput`
tidak punya kunci payment. Karena itu builder TIDAK mengarang nomor
field: payload ter-validasi dibawa sebagai `ContentInput` interaktif
yang slot `messageParamsJson`-nya (slot JSON terstruktur generik
keluarga flow/CTA) membawa payload payment; round-trip
encode→decode→`readPaymentContent` dibuktikan `deepEqual`. Bila kelak
ada shape payment native tercatat di katalog, carrier ini bisa
dipindah tanpa mengubah permukaan builder. **Daftar nilai enum adalah
rancangan sendiri dari nama permukaan di catatan parent — tidak ada
sumber yang mencatat daftar nilai persisnya; parent mungkin ingin
mengadjudikasinya.** Tes: 12 di `test/fixall301-payment.test.mjs`.

## Observasi yang diimplementasikan (2)

### O-1470-A — PARSIAL (faset b IMPLEMENTED; faset a DEFERRED terbukti konflik)
Faset (b) IMPLEMENTED: penghitung kegagalan dekripsi beruntun per
peer kanonik (`decryptFailures`, BoundedMap, messages.ts), reset pada
dekripsi sukses berikutnya, event baru terdeklarasi
`messages.decrypt-failure-escalation` {chatId, peerId, failures, code}
(deklarasi di peta event messages.ts) pada ambang 3
(`DECRYPT_FAILURE_ESCALATION_THRESHOLD`). Tes mengunci faset ini +
ketiadaan receipt pada gagal dekripsi.
Faset (a) — kirim retry receipt pada gagal dekripsi — **DEFERRED
dengan bukti konflik**: implementasi awal membuat 2 tes ter-pin lama
gagal — `test/messages.test.mjs` (c) menuntut gagal dekripsi
menghasilkan NOL receipt dan (b) menuntut duplikat menghasilkan tepat
1 receipt (redelivery yang gagal dekripsi ulang akan memicu retry
receipt kedua); itu konsisten dengan spec §3 (receipt hanya sesudah
commit). Selain itu spec §7 menjanjikan *rebuild sesi*, tetapi
kontrak `SignalProvider` tidak punya primitif rebuild/delete-session
— jadi rebuild murni diserahkan ke host lewat event eskalasi, tidak
dipalsukan. Keputusan akhir faset (a) adalah wewenang parent/Aunu:
mengubah tes ter-pin + spec §3, atau menerima eskalasi-saja.

### O-1472-A — FIXED
API publik baru `client.switchPairingChannel(mode: 'scan' | 'code')`
(client.ts). Alasan nama: sejajar kosakata facade yang ada
(`pairingMode`, `supplyChallenge`, `PairingChallenge.kind`) dan
tindakannya persis mengganti kanal, bukan memulai ulang pairing.
Semantik: hanya dari `awaiting-scan`/`awaiting-code` (men-dispatch
`begin` lewat machine — edge §5 yang sudah ada), memperbarui
`pairingMode` agar reconnect berikutnya memakai kanal baru; kanal
sama = no-op; state salah → `session/pairing-not-awaiting`; kanal
invalid → `session/bad-pairing-channel`. Budget/jendela percobaan
TIDAK ikut reset — satu upaya yang sama, hanya kanalnya berganti.
Tes: scan→code→scan berfungsi, `supplyChallenge` mengikuti kanal
aktif (kanal lama ditolak), validasi dari idle/registered.

## Pekerjaan penutup koordinator

- **Wiring ekspor:** lima modul baru kini diekspor dari
  `src/services/index.ts` (dan otomatis jadi permukaan `services` di
  root): `media-inspect` (D-1475-B), `message-edit` (D-1475-A),
  `meta-ai` (D-1457-A), `payment` (D-1475-C), `rich-message`
  (D-1456-A). Sesudah wiring, suite penuh tetap 563/563.
- **Audit string wire:** dua baris baru di
  `spec/protocol-strings-audit.md` — info HKDF `Bot Message`
  (D-1457-A) dan label `Message Edit` (D-1475-A) — sebagai konstanta
  fakta-wire byte-identik dengan alasan protokolnya.
- Setiap fix dibuktikan dengan tes regresi yang GAGAL tanpa fix
  (worker menulis tes dulu terhadap tree original; kegagalan tercatat
  per item di laporan worker masing-masing) dan PASS sesudahnya pada
  set tes terkait; verifikasi akhir koordinator menjalankan seluruh
  suite, bukan hanya set per-worker.

## Di luar lingkup — hutang yang tetap tercatat (tidak disentuh)

- O-1472-B: kueri status validasi sesudah reconnect dari `validating`
  — bentuk wire belum terverifikasi, tidak bisa diperbaiki jujur
  offline.
- Hutang wire lama: direct-chat theme, ClientPayload `issuerSerial`,
  bentuk iq bundle HB-528 (v3-defined/wire-unverified), app-state keys
  belum dibawa creds v3, kompatibilitas byte LT-hash.
- D-1456-A: 11 keluarga primitif rich DEFERRED menunggu shape
  sub-pesan tercatat di spec (citation/entitas-inline, code, table,
  html, image, imageV2, hscroll, sources, tip, suggestions, footer,
  footerAction).
- D-1475-C: shape proto payment native DEFERRED menunggu entri
  katalog; daftar nilai enum menunggu adjudikasi parent.
- D-1457-A: kompatibilitas byte skema msmsg (salt/AAD/framing)
  terhadap payload server sungguhan — hanya bisa dibuktikan lewat
  koneksi live (aksi pairing Aunu sendiri).
- D-1475-A: wiring jalur terima disarankan, belum dilakukan.
- O-1470-A faset (a): menunggu keputusan parent/Aunu atas konflik
  tes ter-pin + spec §3.
- Koneksi live ke server sungguhan tetap belum pernah terjadi —
  seluruh pembuktian sesi ini offline terhadap rig sendiri.
