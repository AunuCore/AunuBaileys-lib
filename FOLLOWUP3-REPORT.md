# Laporan Sesi Follow-up 3 — aunucore-v3 (29 November 2026)

Perintah Aunu (29 Nov 2026 00:25 WIB): "Fix dulu semua baru publish
nanti" + "Dan pastikan rich message aman". Deadline keras **05:30
WIB** hari ini. Baseline masuk: Massive Update + Follow-up 2 selesai
dan parent-verifikasi, suite **402/402**. Satu agen, tanpa subagen.

**Hasil akhir: keempat item inti SELESAI (HB-538, HB-539, HB-540,
audit rich message) dengan probe t1447/t1448/t1449 FLIP;
`npm run build` 0 error; `npm test` 442/442 PASS (402 + 40 tes baru)
+ cek resolusi tipe lulus; suite berjalan sampai selesai. Nama paket
+ versi tidak diubah (`aunucore-v3` / `0.0.0-local.0`). Tiga item
bonus (HB-541, HB-542, HB-528 addendum facet 2) juga selesai dan
terbukti flip — lihat §5–§7.**

---

## 1. HB-540 (MEDIUM) — pesan grup pertama hilang saat tiba berurutan rapat setelah distribusi sender-key (FIXED)

Dispatcher stanza memanggil `handleIncoming` fire-and-forget tanpa
serialisasi terima; dekripsi grup memuat state sender-key sebelum
commit `processGroupDistribution` dari stanza distribusi tepat di
depannya mendarat → `signal/no-sender-key` → pesan hilang tanpa
receipt dan tanpa pemulihan (v3 tidak mengirim retry receipt atas
decrypt failure).

**Fix (`src/services/messages.ts`):** antrean terima per-pengirim.
`enqueueReceive` membungkus handler `onNode('message')` di
`start()`; kunci antrean adalah peer id PENGIRIM
(`peerIdFromJid(sender)`, bukan chatId) — distribusi tiba di chat
1:1 pengirim sementara ciphertext grup tiba di chat grup, jadi hanya
kunci pengirim yang menyerikan keduanya (dikanonikalisasi via
`identity.pnFor` bila bentuk alamat lain sudah tertaut). Rantai
promise per kunci, entri dihapus saat mengering; watchdog berbatas
`lockTimeoutMs` memakai event `messages.lock-watchdog` yang sama
dengan send lock — saat timeout stanza tetap diproses (wait
dibatalkan, holder tidak pernah dibunuh, tidak ada pesan yang dibuang
karena antrean macet). Anggaran 1.000 antrean
(`MAX_RECEIVE_QUEUES`): pengirim baru di luar anggaran berbagi satu
rantai overflow (serialisasi mengasar, tidak hilang). `dispose()`
mengosongkan antrean; tugas yang sudah antre tapi belum jalan
melewatkan `handleIncoming` bila service sudah di-dispose. Handler
retry-receipt tetap tidak diantrekan.

**Tes:** `test/followup3-messages.test.mjs`, 2 tes — 10/10 trial
back-to-back distribusi + ciphertext grup → upsert grup; plus tes
drop-saat-dispose. Dibuktikan GAGAL pra-fix lewat revert sementara
(trial timeout menunggu upsert ke-2; tes dispose gagal).

**Probe t1449, dijalankan ulang terhadap build hasil fix — FLIP:**

- P1: LOST-GROUP **0/10** (dari 10/10); tiap trial upserts=2, failures=[], receipts=2
- P2 kontrol (tunggu antar stanza): 2/2 OK

## 2. HB-538 (LOW) — loop failover `uploadMedia` tak berbatas saat refresh mengembalikan hostname baru (FIXED)

`catch` di `uploadMedia` (`src/services/media.ts`) mengganti
`hostnames` dengan daftar segar setiap kegagalan, jadi `for(;;)`
selalu menemukan host yang belum dicoba (parent: 2.609 percobaan +
2.609 query media_conn dalam 3 dtk, masih pending).

**Fix:** anggaran percobaan keras `MAX_UPLOAD_ATTEMPTS = 8` per
panggilan — loop berhenti saat anggaran habis meski setiap refresh
mengiklankan host baru; refresh dilewati bila anggaran sudah habis
(tidak ada lagi round-trip iq yang sia-sia). Daftar host awal tetap
dipakai apa adanya; perilaku daftar stabil dan kode error tidak
berubah (`service/upload-failed`).

**Tes:** `test/followup3-media.test.mjs`, 2 tes — host berotasi
menetap di `service/upload-failed` setelah tepat 8 percobaan / 8
query; kontrol 2 host tetap menetap setelah tepat 2 percobaan.
Dibuktikan GAGAL pra-fix (tes host-berotasi tidak pernah menetap;
"Promise resolution is still pending", dimatikan pada ~25 dtk).

**Probe t1447, dijalankan ulang — FLIP:**

- P1: `settled = ["rejected","service/upload-failed"]`, fetch attempts = 8, media_conn queries = 8 (label probe "NOT-PROVEN" = perilaku tak-berbatas sudah hilang)
- P2 kontrol: `service/upload-failed` setelah tepat 2 percobaan → CONTROL-OK

## 3. HB-539 (LOW) — `requireKeys` tidak memeriksa panjang kunci cipher app-state (FIXED)

`valueEncryptionKey` 16/24 byte lolos cek `instanceof` + non-empty,
lalu `createCipheriv('aes-256-cbc', …)` melempar raw `RangeError
ERR_CRYPTO_INVALID_KEYLEN` (bukan KernelError).

**Fix (`src/services/appstate.ts`):** `requireKeys` menolak
`valueEncryptionKey` yang panjangnya ≠ 32 dengan
`service/requires-app-state-keys` sebelum mencapai cipher. Kunci MAC
tetap tidak dibatasi panjang (HMAC menerima panjang berapa pun);
hanya kunci cipher yang di-gate keras. Tidak ada jalur decipher
`valueEncryptionKey` lain di berkas ini.

**Tes:** `test/followup3-appstate.test.mjs`, 5 tes — 16/24/48 byte
ditolak terstruktur; 32 byte OK; MAC 16 byte tetap OK. Dibuktikan
GAGAL pra-fix (3 tes gagal dengan raw `RangeError: Invalid key
length`).

**Probe t1448, dijalankan ulang — FLIP:**

- T1 enc=32 OK; T2 enc=16 → KernelError `service/requires-app-state-keys`; T3 enc=24 → KernelError; T4 enc=0 → KernelError (tidak berubah); T5 vmac=16 enc=32 OK (tidak berubah)

## 4. Audit keamanan rich message — SELESAI, 2 kelas cacat diperbaiki

Permukaan yang diaudit (dari `spec/content-catalog.md` + kode):
`interactive` (termasuk varian carousel, field 7), `a2ui` (field
45), `buttons` (field 42), `list` (field 36), `product` (field 30),
`aiRichResponse` (field 97), balasan `buttonReply` (field 29) dan
`listReply` (field 39), plus modifier lintas bentuk viewOnce (field
37/55/59), aiLabel, dan secureMetaServiceLabel. Dua probe
malformed-input terhadap dist: encode salah-tipe / nested-hilang /
oversized per tipe, parse byte-terpotong / salah-tipe /
nesting-dalam per arah, relay round-trip per tipe.

**Cacat terbukti #1 — rekursi nesting konten tanpa batas
(`src/services/message-proto.ts`):** forward berantai, quoted stub
berantai, wrapper viewOnce, wrapper limitSharing (field 99),
carousel bersarang, dan stub quoted di wire — semuanya melempar raw
`RangeError: Maximum call stack size exceeded` pada kedalaman
1000–20000 (encode) / 2000–20000 (parse), termasuk input siklik
dari host. **Fix:** cap `MAX_CONTENT_DEPTH = 32` (cermin pola codec
`MAX_NODE_DEPTH` / `depth-exceeded`) yang di-thread melalui
`buildMessageProto` → `encodeShape` → `buildContextInfo`/
`encodeInteractive` dan `parseMessageProto` → `parseCore` →
`parseContextInfo`/`parseInteractive`; pelanggaran gagal dengan
`content/depth-exceeded` (KernelError). Nesting sah hanya segelintir
level; 32 memberi headroom besar dengan margin jauh dari batas
stack (overflow encode mulai ~1000, parse ~2000).

**Cacat terbukti #2 — silent drop di `encodeInteractive`:** field
`buttons` berupa string, `headerTitle`/`bodyText` berupa angka, dan
array `buttons`/`cards` kosong dikodekan seolah field itu tidak ada
(pesan terkirim berbeda dari yang diminta host, tanpa error).
**Fix:** field yang hadir tapi salah bentuk / array kosong kini
gagal dengan `content/invalid-interactive` — aturan yang sama
dengan encoder legacy `buttons`/`list`. Parse juga tidak lagi
menghasilkan `cards: []` kosong, supaya relay pesan wire malformed
itu tidak tersandung aturan baru.

**Terbukti aman (tidak diubah):** semua input salah-tipe /
nested-hilang lainnya gagal terstruktur (`content/invalid-*`);
semua byte terpotong/salah-bentuk gagal terstruktur
(`session/bad-protobuf`, `content/empty-message`,
`content/unknown-shape`); array oversized host (100k tombol / 100k
vote / 10k seksi) linear tanpa crash — tidak ada batas spec untuk
jumlah host, jadi tidak dibuat-buat; relay: paritas
generate↔relay 9/9 tipe (secret dipertahankan, penggantian secret
bekerja), tidak ada injeksi default (produk tanpa owner tetap tanpa
owner; interactive tanpa footer tetap tanpa footer);
`messageSecret` salah panjang tetap ditolak; label aman tetap
memaksa biz+secret.

**Tes:** `test/followup3-content.test.mjs`, 20 tes — batas 32/33
encode+parse, siklik, silent-drop, kontrol. Dibuktikan GAGAL
pra-fix (15/20 gagal; 5 yang lulus adalah kontrol batas 32/10).

**Probe audit, dijalankan ulang — FLIP:** P25/P27/P28/P29/P30 kini
`KERNEL content/depth-exceeded`; relay R0–R13 tidak berubah.

## 5. HB-541 (LOW, bonus run-1450) — cabang rotasi retry-receipt grup mencatat pengiriman sebelum terkirim (FIXED)

`handleGroupRetryReceipt` menimpa `distributionDelivered` dengan
`{ keyId: BARU, members: [requester] }` SEBELUM
`sendDistributionToMember` berjalan. Bila pengiriman gagal, catatan
palsu mengklaim requester memegang chain baru, sehingga group send
berikutnya melewatinya namun tetap resolve — kegagalan keras
`messages/no-session` tersamarkan menjadi non-delivery diam-diam.

**Fix (`src/services/messages.ts`):** `set` dipindah ke SETELAH
`sendDistributionToMember` resolve (pola add-after-success yang
sama dengan `ensureGroupDistribution` / HB-526 addendum). Bila
gagal, catatan lama tetap jujur dan group send berikutnya mencoba
distribusi lalu gagal keras + dead-letter.

**Tes:** `test/followup3-retry.test.mjs`, 2 tes (bentuk probe t1450)
— gagal-rotasi → group send berikutnya melempar
`messages/no-session` + dead-letter; sukses-rotasi → catatan
diperbarui, send berikutnya tidak mendistribusi ulang. Dibuktikan
GAGAL pra-fix (tes pertama gagal: send resolve, bukan throw).

**Probe t1450, dijalankan ulang — FLIP:** P1 kini melempar
`KernelError: messages/no-session` pada group send ke-2 (probe P1
meng-assert perilaku buggy, jadi throw itu sendiri adalah flip-nya;
perilaku kontrol P2 tidak berubah).

## 6. HB-542 (LOW, bonus run-1451) — `connectTimeoutMs` / `keepAliveMs` tak diklem ke rentang timer 32-bit (FIXED)

Nilai > 2.147.483.647 ms meluap di timer Node menjadi ~1ms:
handshake client abort dalam ~11ms (bukan ~34 hari) dan keepAlive
WsTransport menjadi ping storm (~533 ping dalam 600ms).
`sanitizePositiveMs` (client) dan `positiveMsOr` (WsTransport)
hanya memeriksa finite + >0; `startKeepAlive` memakai `keepAliveMs`
mentah.

**Fix:** klem ke `MAX_TIMER_MS` di batas sanitasi —
`sanitizePositiveMs` di `src/client/client.ts` (menutup
`connectTimeoutMs` client; jalur keepAlive client sudah aman karena
diklem lagi ke 1 jam), `positiveMsOr` + `startKeepAlive` di
`src/kernel/transport/ws-transport.ts` (menutup `connectTimeoutMs`
dan `keepAliveMs` WsTransport). Mengikuti pola
`sanitizeRotationMs`/`sanitizePrewarmDelayMs` yang sudah ada.

**Tes:** `test/followup3-timers.test.mjs`, 5 tes (bentuk probe
t1451) — 3e9 masih pending setelah 500ms (client + transport), 0
ping dalam 600ms; kontrol 300ms / 100ms tidak berubah. Dibuktikan
GAGAL pra-fix (3/5 gagal; 2 kontrol lulus).

**Probe t1451, dijalankan ulang — FLIP:** pasca-fix probe tidak
mencetak apa pun dalam 20 dtk (P1 menunggu timeout yang sudah
diklem ~24,8 hari; probe aslinya tidak punya jendela observasi,
jadi tidak bisa selesai pasca-fix — bukti flip-nya adalah tes
regresi + run berbatas ini). Pra-fix (parent): P1 11,0ms, P3 12,3ms,
P5 533 ping.

## 7. HB-528 addendum facet 2 (LOW-MEDIUM, bonus run-1452) — `ownPreKeyBundle` mencetak ulang id one-time yang sudah terpakai (FIXED)

`ownPreKeyBundleLocked` (`src/signal/engine-provider.ts`)
mengalokasikan batch berikutnya dari `max(store.preKeyIds()) + 1`,
tanpa high-water mark dan tanpa validasi rentang. Engine menghapus
one-time pre-key setelah dekripsi pkmsg berhasil, sehingga max
tersimpan MENYUSUT: bundle berikutnya mencetak ulang id max yang
terpakai dengan material BERBEDA sementara bundle lama masih terbit
— peer yang membangun sesi dari bundle basi mengenkripsi ke private
key yang sudah tidak ada di store → `signal/decrypt-failed`. Faset
kedua: tanpa guard `startId + oneTimeCount - 1 <= MAX_KEY_ID`,
setelah mencetak id 2147483647 bundle berikutnya mencetak id
2147483648 — di luar rentang. Berbeda dari faset run-1445
(konkurensi, sudah diperbaiki serializeOp) — ini sekuensial +
digerakkan konsumsi engine.

**Fix:** high-water mark `oneTimePreKeyHighWater` di provider, hanya
naik. `createPreKeysRaw` (jalur mint bersama ketiga entry point:
bootstrap, `generatePreKeys`, `ownPreKeyBundle`) memajukannya
melewati tiap batch yang berhasil dicetak; `ownPreKeyBundleLocked`
juga menyerap max tersimpan yang teramati (menutup store hasil
restore yang tidak pernah dicetak lewat instance ini), lalu
mengalokasikan dari `mark + 1` dengan guard rentang yang sama
dengan `generatePreKeys` (`signal/invalid-argument` bila meluap).
Jalur bahagia tidak berubah: tanpa konsumsi, id batch berikutnya
sama seperti sebelumnya.

**Tes:** `test/followup3-prekeys.test.mjs`, 4 tes (bentuk probe
t1452) — max terpakai tidak dicetak ulang (36..40), id dari
`generatePreKeys` publik tercakup mark yang sama, kontrol id-31
tetap mendekripsi, mint melewati MAX gagal terstruktur dan provider
tetap bisa dipakai. Dibuktikan GAGAL pra-fix (3/4 gagal; kontrol
lulus).

**Probe t1452, dijalankan ulang — FLIP:** P1 `no-reuse` (dari
HWM-REUSE-PROVEN); P3 melempar `signal/invalid-argument` (dari
OVERFLOW-ID-MINTED). Catatan jujur: P2 (peer C memakai bundle basi
id-35) tetap gagal `signal/decrypt-failed` — itu inheren: kunci
yang terpakai sudah hilang dari store dan tidak ada fix yang bisa
menghidupkannya kembali; yang diperbaiki adalah tidak ada bundle
segar yang menerbitkan ulang id terpakai itu.

---

## Pengamatan yang tidak diperbaiki

- `ReconnectTimer` di `src/kernel/transport/transport.ts` memakai
  `sanitizePositiveMs` sendiri untuk `baseMs`/`maxMs` tanpa klem
  `MAX_TIMER_MS` — backoff dengan cap sangat besar bisa meluap
  dengan cara yang sama. Belum dibuktikan dengan probe; dicatat
  untuk antrean, jangan diperbaiki tanpa adjudikasi.
- Array oversized dari host (100k tombol/vote) diterima linear
  tanpa crash — tidak ada batas spec untuk jumlah host, jadi tidak
  dibuat-buat.
- Parse-side tetap toleran terhadap field yang hilang (default
  `''`/kosong) — pola yang sudah mapan di layer ini; kriteria parse
  adalah tidak crash / tidak ada orphan rejection, bukan
  strictness.

## Verifikasi akhir

- `npm run build` — **0 error** (ESM + CJS + .d.cts).
- `npm test` — **442/442 PASS, 0 fail**, berjalan sampai selesai
  (tes runtime ±24 dtk; total perintah ±42 dtk). Cek resolusi tipe
  konsumen lulus sebagai bagian dari `npm test`. Rincian tes baru
  (+40): appstate 5, media 2, messages 2, retry 2, content 20,
  timers 5, prekeys 4.
- Grep kata terlarang (`baileys|itsliaaa|ourin|whiskeysockets|zapo|
  whatsmeow`, segala kapitalisasi) atas seluruh pohon di luar
  `node_modules`/`dist`: **NIHIL** di luar baris yang
  mendokumentasikan pola grep itu sendiri di `WORKLOG.md` /
  `FOLLOWUP-REPORT.md` / `MASSIVE-UPDATE-REPORT.md` /
  `FOLLOWUP2-REPORT.md` / `FOLLOWUP3-REPORT.md`.
- Probe: t1447 FLIP, t1448 FLIP, t1449 FLIP (0/10), t1450 FLIP
  (throw `messages/no-session`), t1451 FLIP (tidak ada penolakan
  cepat dalam 20 dtk + tes regresi 5/5), t1452 FLIP (P1 no-reuse, P3
  structured throw), audit rich probe FLIP (P25/P27–P30 →
  `content/depth-exceeded`, relay tidak berubah).
- Setiap tes regresi dibuktikan GAGAL tanpa fix-nya (revert sementara
  per berkas → jalankan → pulihkan byte-identik).
- Tidak ada publish, push, remote git, koneksi WhatsApp sungguhan,
  perubahan nama/codename, atau kenaikan versi selama sesi ini.
  Pohon 2.x tidak disentuh; heartbeat ledger tidak disentuh;
  cron/job publish tidak disentuh.
