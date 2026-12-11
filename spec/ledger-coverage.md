# Peta Cakupan Ledger Bug — dari Riwayat 1.x/2.x ke v3

Spesifikasi Fase 0 — draf kerja lokal
Tanggal: 27 November 2026
Status dokumen: **KERANGKA + ISI SEBAGIAN** — lihat bagian "Status pengisian" di akhir.

## Tujuan

Seluruh riwayat bug dan perbaikan dari lini 1.x dan 2.x wajib tercakup di
v3, supaya kelas error yang sama tidak terulang di implementasi baru.
Dokumen ini adalah tabel cakupannya: setiap nomor dan addendum di ledger
heartbeat proyek 2.x mendapat satu disposisi eksplisit untuk v3.

Sumber kebenaran (dirujuk generik; berkas konkretnya hidup di luar pohon
v3 sesuai aturan identitas):

- Ledger heartbeat proyek 2.x — nomor HB + addenda, terbuka maupun yang
  sudah ditutup di 1.x/2.x.
- WORKLOG batch rilis 2.x (termasuk batch 2.8.0 dan batch sebelumnya).
- Inventaris paritas (458 ekspor runtime dan permukaan API terdokumentasi).

## Angka target cakupan

| Kelompok | Jumlah |
|---|---|
| Nomor HB terbuka | 76 |
| Addenda terbuka | 176 |
| Riwayat FIXED di 1.x/2.x (nomor + addenda yang sudah ditutup) | seluruhnya — dihitung persis saat pengisian Fase 2 dari ledger |
| **Total baris tabel akhir** | **252 terbuka + seluruh riwayat FIXED** |

Tidak ada entri ledger yang boleh hilang diam-diam: entri yang tidak
masuk tabel adalah kegagalan gerbang, bukan kelalaian yang dibiarkan.

## Kategori disposisi

Setiap baris tabel memakai tepat satu dari tiga disposisi:

- **(a) INVARIAN DESAIN** — bug dirancang-keluar oleh konstruksi: v3
  membuat keadaan penyebab bug tidak dapat direpresentasikan, atau
  menutup jalurnya secara struktural. Baris wajib menyebut invarian dan
  berkas spec yang menetapkannya.
- **(b) TES REGRESI** — bug sudah diperbaiki di 1.x/2.x; suite v3 wajib
  memiliki tes yang membuktikan bug tidak terulang di implementasi v3.
  Baris wajib menyebut nama/berkas tes (atau status "tes belum ditulis —
  antrean Fase 2").
- **(c) DEFERRED** — ditunda dengan alasan eksplisit tertulis. Sub-kasus
  khusus: **KEPUTUSAN TERBUKA** — item yang ditahan oleh keputusan pemilik
  (HELD); tidak boleh diputuskan oleh tim build, tidak boleh dihilangkan.

## Gerbang Fase 2 (diperketat)

Paritas Fase 2 **tidak boleh dinyatakan selesai** sebelum tabel ini 100%
terisi: setiap entri ledger (terbuka + riwayat FIXED) punya baris dengan
disposisi, dan setiap disposisi (b) menunjuk tes yang benar-benar ada dan
hijau di suite v3. Kelas gerbang A–D dari dokumen persiapan tetap berlaku;
dokumen ini memperluasnya ke seluruh ledger.

## Isi per kelas gerbang (dari dokumen persiapan)

### Kelas A — Kebocoran sumber daya (lifecycle)

Invarian payung: setiap timer, listener, cache, dan antrean punya pemilik
tunggal, batas ukuran, dan jalur dispose yang mengembalikan hitungan ke
nol — dibuktikan tes. Spec terkait: `resource-budget.md`.

| Entri | Disposisi | Invarian / tes |
|---|---|---|
| HB-506 | (a) INVARIAN DESAIN | Anggaran per subsistem + dispose idempoten; `resource-budget.md` |
| HB-511 (cache media bocor) | (a) + (b) | Cache berbatas dengan eviksi LRU/TTL (`BoundedMap`); tes store di suite v3 — SUDAH ADA (batas + TTL) |
| Kelas timer yatim (pola umum ledger) | (a) | Timer selalu terdaftar pada pemilik; ReconnectTimer berhenti permanen sesudah `stop()` — tes bus SUDAH ADA |

### Kelas B — Error pairing & material kunci

Invarian payung: satu titik normalisasi material kunci; semua bentuk
input (Buffer/Uint8Array/base64) menjadi Buffer tervalidasi panjang, atau
ditolak dengan error terstruktur. Spec terkait:
`pairing-state-machine.md`.

| Entri | Disposisi | Invarian / tes |
|---|---|---|
| HB-494 + faset-fasetnya (material kunci string lolos sebagai blob UTF-8) | (a) + (b) | Normalisasi satu titik menolak bentuk tak dikenal; tes creds di suite v3 — SUDAH ADA (terima 3 bentuk sah, tolak panjang salah + bentuk rusak) |
| HB-191 faset 2 | (a) | Penulisan creds atomik + rollback dari snapshot; `pairing-state-machine.md` |
| HB-428 / HB-243 | (a) | Mesin keadaan pairing eksplisit; tidak ada latch permanen — kegagalan selalu punya jalur reset |
| Kelas "error mentah lolos ke pemanggil" | (a) | Semua kegagalan pairing berbentuk kelas error terstruktur berkode stabil |

### Kelas C — Kegagalan kirim/terima (pipa pesan)

Invarian payung: urutan pipa terima terkunci (dekripsi → commit →
receipt), tidak ada sukses yang difabrikasi, paritas stempel rahasia
pesan antara jalur bangun dan jalur relay. Spec terkait:
`send-receive-pipeline.md`.

| Entri | Disposisi | Invarian / tes |
|---|---|---|
| HB-503 (HIGH) | (b) TES REGRESI | Sudah fixed di 2.8.0; tes regresi v3 wajib di Fase 2 saat lapisan pesan dibangun |
| HB-2026-1113-223 addendum ke-10 & ke-11 (HIGH) | (b) TES REGRESI | Sama — antrean Fase 2 |
| HB-388 addendum 1 (HIGH) | (b) TES REGRESI | Sama — antrean Fase 2 |
| HB-502 (stempel messageSecret tak paritas) | (a) | Satu fungsi stempel dipakai kedua jalur; `send-receive-pipeline.md` |
| HB-435 faset 4 (IQ hasil-kosong difabrikasi jadi sukses) | (a) | Invarian "tidak ada sukses fabrikasi": hasil kosong dari server adalah error terstruktur, bukan keberhasilan |
| HB-446 faset 2 | (c) DEFERRED | Sisa defer batch 2.8.0 — deteksi sesi pemenang ter-trim belum terverifikasi; masuk antrean batch berikutnya di 2.x dan penilaian ulang di Fase 2 |

### Kelas D — Pesan kaya (rich message)

Invarian payung: katalog tipe konten spec-first; setiap bentuk punya
vektor emas; validasi bentuk di satu batas sebelum encode — tidak ada
TypeError mentah dari kedalaman encode. Spec terkait:
`content-catalog.md`.

| Entri | Disposisi | Invarian / tes |
|---|---|---|
| HB-500 (cabang interactive/a2ui hilang; node `<biz>` wajib) | (a) + (b) | Katalog memuat syarat `<biz>` per bentuk; entri katalog kartu interaktif SUDAH ditulis di `content-catalog.md`; tes vektor emas Fase 1–2 |
| HB-253 addenda (bentuk kosong lolos guard: interactive/poll/text kosong) | (a) | Validasi batas: bentuk kosong ditolak terstruktur sebelum encode |
| HB-325 addenda (elemen non-string melempar TypeError mentah saat encode) | (a) | Batas validasi yang sama — kegagalan selalu error terstruktur berkode |
| Temuan render LID (26 Nov 2026) | (a) | Aturan pengalamatan per tipe konten: bentuk eksotis wajib alamat nomor telepon; `send-receive-pipeline.md` + modul identity v3 (tes SUDAH ADA) |

## Contoh per kategori (di luar kelas A–D)

| Entri | Disposisi | Catatan |
|---|---|---|
| HB-496 (timer `end()` di-unref sehingga proses senyap tak pernah selesai) | (a) INVARIAN DESAIN | Aturan kepemilikan timer: timer yang menahan penyelesaian tidak boleh di-unref; invarian lifecycle Kelas A |
| HB-505 + faset (predikat JID melempar untuk input non-string) | (a) INVARIAN DESAIN | Parsing JID bertipe + guard di batas; fungsi codec JID v3 tidak melempar TypeError mentah |
| HB-2026-1112-112 addendum (inflate tanpa batas) | (a) + (b) | Batas inflater 128 MiB + kedalaman node 512 di codec; tes guard decoder SUDAH ADA di suite v3 |
| HB-410 addendum faset 4 (guard `typeof === 'number'` meloloskan NaN/float) | (a) INVARIAN DESAIN | Aturan validasi numerik: selalu `Number.isInteger` + rentang, tidak pernah `typeof` saja |

## Keputusan terbuka (HELD — kategori (c), jangan diputuskan tim build)

| Entri | Alasan penahanan |
|---|---|
| HB-350 faset utama | Keputusan pemilik — menunggu sinyal |
| HB-407 faset perbaikan yatim | Keputusan pemilik — menunggu sinyal |
| HB-38 addendum | Faset utama tertutup; addendum ditahan pemilik |
| HB-2026-1112-60 + addenda 1/2/3 | Mutex relay / pencarian LID berulang / watchdog liveness transaksi — redesign ditahan pemilik |
| Latency #2 (redesign transaksi global relayMessage) | Ditahan pemilik; berkaitan HB-2026-1112-60 |
| HB-410 keputusan TOFU (isTrustedIdentity) | Keputusan keamanan pemilik — v3 mewarisi keadaan "belum diputuskan" apa adanya |

## Status pengisian

- Sesi build ini: kerangka tabel + isi kelas A–D + contoh per kategori +
  daftar HELD — **SEBAGIAN**.
- Pengisian 100% (252 baris terbuka + seluruh riwayat FIXED, satu per
  satu dari ledger) adalah pekerjaan **Fase 2**, dan merupakan syarat
  gerbang paritas di atas.
- Baris delta fitur (seri D-xxxx) mendapat tabelnya sendiri saat
  pengisian Fase 2; dokumen ini mencakup entri HB.

## Hutang verifikasi

- Jumlah persis riwayat FIXED (nomor + addenda tertutup di 1.x/2.x) belum
  dihitung dari ledger pada sesi ini — dihitung saat pengisian Fase 2 dan
  angka target di atas diperbarui.
- Pemetaan tiap addendum ke kelas gerbang untuk entri di luar contoh di
  atas belum dilakukan; klasifikasi mengikuti akar masalah, bukan nomor.

---

## Disposisi Fase 2 (28 November 2026)

Sesi ini tidak mengisi 252 baris + riwayat FIXED secara penuh — itu tetap
pekerjaan lanjutan (lihat WORKLOG Fase 2). Yang ditambahkan di sini adalah
disposisi untuk semua yang disentuh sesi ini: temuan hunt Gelombang 1–3,
alokasi layanan Gelombang 4–5, dan nomor HB-513–525 (tally sesudah sesi:
**90 nomor + 182 addenda, next HB-526**). Setiap baris (b) menunjuk tes
yang benar-benar ada dan hijau; setiap tes regresi HB di bawah terbukti
GAGAL terhadap kode pra-fix (revert manual) sebelum fix dikembalikan.

### Nomor HB sesi ini

| Entri | Disposisi | Tes regresi v3 |
|---|---|---|
| HB-513 (varint mentah + truncasi) | (b) TES REGRESI | `test/session-hunt.test.mjs` — 3 tes pin (NaN/Infinity/float/field besar) |
| HB-514 (startAll/disposeAll konkuren) | (b) TES REGRESI | `test/platform-hunt.test.mjs` — 3 tes interleaving |
| HB-515 (header frame oversize menjepit sesi) | (b) TES REGRESI | `test/session-hunt.test.mjs` (reassembler) + `test/client.test.mjs` (2 tes close) |
| HB-516 (anggaran pairing tak ditegakkan) | (a) + (b) | Invarian anggaran mesin pairing (`pairing-state-machine.md`); `test/client.test.mjs` — tepat 5 panggilan factory lalu `failed`. Diverifikasi parent lewat probe run-1427 (BUDGET-ENFORCED). |
| HB-517 (distribusi sender-key plaintext) | (b) TES REGRESI | `test/signal-engine.test.mjs` (mismatch/stale/rotasi) + `test/messages.test.mjs` (penolakan plaintext, kerahasiaan wire, tanpa-anggota) |
| HB-518 (distribusi gagal tak pernah dikirim ulang) | (b) TES REGRESI | `test/messages.test.mjs` (retry distribusi, retry-receipt) |
| HB-519 (patch gagal tetap memajukan versi) | (b) TES REGRESI | `test/domains.test.mjs` — 5 tes (P1a/P1b/P1c + sekuensial + resync) |
| HB-520 (reactToMessage/rejectCall fabrikasi sukses) | (b) TES REGRESI | `test/domains.test.mjs` — 2 tes (iq error 404 → `iq/error`) |
| HB-521 (emit favorites >256) | (b) TES REGRESI | `test/domains.test.mjs` — 1 tes (wire 256+44, emit 256+44) |
| HB-522 (downloadMedia tanpa validasi sumber + tanpa cap) | (b) TES REGRESI | `test/domains.test.mjs` — 3 tes (allowlist/skema, abort mid-stream, fallback arrayBuffer) |
| HB-523 (mediaKey panjang-salah lolos encode) | (b) TES REGRESI | `test/content.test.mjs` — 1 tes (16/33 byte ditolak; jalur relay via proto wire tangan) |
| HB-524 (evisi BoundedMap query pending diam-diam) | (b) TES REGRESI | `test/codec-hunt.test.mjs` (3 tes hook) + `test/client.test.mjs` (1 tes 1001 query). Diverifikasi parent lewat probe run-1427 yang dijalankan ulang: DEFECT SUDAH TIDAK TERBUKTI. |
| HB-525 (close kegagalan dekripsi/framing menjepit sesi mati) | (b) TES REGRESI | `test/client.test.mjs` — 2 tes (frame ciphertext acak 48 byte; header oversize + pemulihan): close dilaporkan `unexpected: true`, query pending di-reject `session/transport-closed`, reconnect terjadwal |

### Kelas hunt Gelombang 1 (temuan → disposisi)

| Kelas | Disposisi | Bukti v3 |
|---|---|---|
| Error mentah lolos ke pemanggil (temuan parent #1 `register()`, temuan 1-A/1-B/1-C sejenis) | (a) INVARIAN DESAIN | Semua kegagalan berbentuk kelas error terstruktur berkode stabil (`src/kernel/errors.ts`); tes pin per situs di `test/codec-hunt.test.mjs`, `test/session-hunt.test.mjs`, `test/platform-hunt.test.mjs` |
| Guard deref data wire (codec, proto, creds, stanza) | (a) + (b) | Guard bentuk di batas + error terstruktur; tes guard decoder + validasi input di suite hunt |
| Koleksi tanpa batas (BoundedMap, dedup, store, cache) | (a) | Setiap koleksi punya batas + eviksi tertulis (`resource-budget.md`); HB-524 menambah hook eviksi agar eviksi tak pernah diam-diam |
| Timer/listener tanpa pemilik | (a) | `dispose()`/`end()` mengembalikan nol listener/timer — tes lifecycle di suite |
| Sanitiasi angka di batas (varint, counter, backoff, TTL) | (a) + (b) | Aturan HB-410 faset 4 (selalu `Number.isInteger` + rentang); HB-513 adalah tes pin kelas ini |

### Alokasi layanan Gelombang 4–5 (INVENTORY → v3)

| Keluarga | Disposisi | Status v3 |
|---|---|---|
| Pesan + 31 bentuk konten | (b) TES REGRESI | NYATA — `test/content.test.mjs` (round-trip semua bentuk + vektor emas) + `test/messages.test.mjs` (pipa kirim/terima) |
| Grup, chat, kontak, presence, newsletter, media, app-state, privasi, business, calls, IQ | (b) TES REGRESI | NYATA — `test/domains.test.mjs` (21 tes Gelombang 4 + 11 tes HB-519–522) |
| Poll manager (delta ekosistem) | (b) TES REGRESI | NYATA — `test/messages.test.mjs` (pembuatan + agregasi vote + dekripsi vote) |
| Chat favorites (delta ekosistem) | (b) TES REGRESI | NYATA — `test/domains.test.mjs` (SET/REMOVE + batching HB-521) |
| Anti-tele (delta ekosistem) | (b) TES REGRESI | NYATA — `test/domains.test.mjs` (offer → reject + auto-reply + cooldown) |
| Direct-chat theme (delta ekosistem) | (c) DEFERRED | HUTANG — bentuk wire-nya protocol message via pipa relay, bukan iq; `SessionPort` tidak mengekspos relay pesan. 3 method melempar `service/unsupported` dengan alasan tercatat. |
| Komunitas 23, GraphQL 17, interop 25, akun terkelola 20, registrasi 20, transport Mex 1 | (a) INVARIAN DESAIN | Di luar jangkauan sesi ini BY DESIGN: 106 method bernama di `src/services/unsupported.ts`, semua melempar `service/unsupported` — bukan stub diam, bukan sukses palsu |
| Event (39 nama) | (b) sebagian / (c) sebagian | 8 nama di-emit kode (`test/domains.test.mjs`, `test/messages.test.mjs` membuktikan pemancar yang ada); 31 nama+tipe tanpa pemancar — HUTANG, permukaan belum dibangun |
| Opsi config (45 + 2 dikecualikan) | (b) TES REGRESI | `test/domains.test.mjs` — 39 nama unik + pengecualian tercatat |

### Adjudikasi wiring media (sesi follow-up Fase 2, 28 November 2026)

| Keluarga | Disposisi | Status v3 |
|---|---|---|
| Wiring media klien (observasi parent recon-1433/1434: NOL pemanggil `uploadMedia`/`downloadMedia` di luar `src/services/media.ts`; Client/SessionPort tanpa permukaan media; `MessagesService.send` butuh field hasil upload yg tak dihasilkan siapa pun) | (a) INVARIAN DESAIN — BY-DESIGN host, BUKAN wiring klien | HUTANG YANG DISADARI: komposisi media adalah tugas host. `MediaInput` hanya membawa field pasca-upload (tidak ada field bytes mentah di `ContentInput` mana pun); semua service memang dikomposisi host lewat ServiceHost; FASE2-REPORT/WORKLOG tidak pernah menjanjikan wiring internal klien. Alur host: `MediaService.uploadMedia(bytes)` → `{ directPath, url, mediaKey, fileSha256, fileEncSha256 }` → masukkan ke input konten. Tidak ada helper komposisi praktis — host memanggil upload manual sebelum mengirim konten media. |

### Status pengisian (diperbarui Fase 2)

- Sesi ini: kerangka + isi kelas A–D + contoh + daftar HELD + **disposisi
  Fase 2 di atas**.
- Pengisian 100% (252 baris terbuka + seluruh riwayat FIXED) TETAP
  pekerjaan lanjutan dan syarat gerbang paritas — belum terpenuhi.

---

## Pengisian lanjutan — sesi Massive Update (28 November 2026)

### Metode hitung sesi ini (dinyatakan eksplisit)

- Denominator yang dapat diaudit dari berkas ledger adalah **judul
  entri**: setiap baris judul `## HB-…` di ledger dihitung satu entri.
  Hasil hitung: **394 judul** (185 judul nomor + 209 judul addendum),
  mencakup **232 nomor basis unik**.
- Angka tally proyek (nomor + addenda terbuka) memakai cara hitung
  lain dan TIDAK sama dengan hitung judul di atas; keduanya tidak
  dicampur di sesi ini. Selisih cara hitung adalah hutang rekonsiliasi
  yang dinyatakan terbuka di bagian akhir seksi ini.
- Keadaan SEBELUM sesi ini: dokumen menyebut 37 nomor unik, tetapi
  hanya **32 nomor basis** yang punya baris disposisi (70 judul minus
  1 judul HB-526 = 69 judul); HB-526 hanya disebut di kalimat tally
  Fase 2 tanpa baris. **199 nomor basis (324 judul) belum punya
  disposisi apa pun.**
- Aturan sesi ini tetap: baris (a) hanya bila invarian tertulis di
  `AGENTS.md` / dokumen spec benar-benar menutup kelas akar masalah
  yang disebut judul entri; baris (b) hanya bila nama tes terverifikasi
  ada di `test/` (grep); selain itu (c) — tidak ada pemetaan karangan.

### Nomor follow-up Fase 2 — HB-526 s/d HB-536 (baru diberi baris)

Sumber status: `FOLLOWUP-REPORT.md` (semua FIXED, +47 tes). Nama tes
di bawah terverifikasi dengan grep di berkas tesnya.

| Entri | Disposisi | Tes regresi v3 (terverifikasi) |
|---|---|---|
| HB-526 (pesan keluar tanpa konfirmasi pengiriman) | (b) TES REGRESI | `test/followup-messages.test.mjs` — "the outbound commit waits for the tracked send to resolve" + 2 tes pendamping; `test/followup-client.test.mjs` — 5 tes `sendNodeTracked`/`sendTracked` |
| HB-527 (tanpa deteksi peer-mati) | (b) TES REGRESI | `test/followup-client.test.mjs` — "WsTransport terminates a peer silent for more than 3 keepalive intervals" + tes kontrol pong |
| HB-528 (klien segar tanpa pre-key) | (b) TES REGRESI | `test/followup-signal.test.mjs` — 6 tes (bootstrap signed + 30 one-time, dekripsi pkmsg pertama, rotasi, bundle); `test/followup-client.test.mjs` — 2 tes unggah bundle |
| HB-529 (stanza `<notification>` tak ditangani) | (b) TES REGRESI | `test/followup-notifications.test.mjs` — 8 tes (grup/chat/account_sync, service tanpa ack — ack milik client core sejak HB-1035 add. 1, malformed tak melempar, dispose melepas langganan) |
| HB-530 (fetch media tanpa timeout) | (b) TES REGRESI | `test/followup-media.test.mjs` — 3 tes (`service/media-timeout` unduh + unggah; timeout tak sah = error config terstruktur) |
| HB-531 (`uploadMedia` hanya `hosts[0]`) | (b) TES REGRESI | `test/followup-media.test.mjs` — 3 tes (failover host kedua + refresh paksa; host kustom lebih dulu; `service/upload-failed` hanya sesudah semua host gagal) |
| HB-532 (kegagalan load store mematikan klien permanen) | (b) TES REGRESI | `test/followup-client.test.mjs` — "connect retries the creds load after a store failure instead of running unloaded" |
| HB-533 (retry receipt 1:1 diabaikan) | (b) TES REGRESI | `test/followup-messages.test.mjs` — 4 tes (kirim ulang id sama bentuk bare + routed; tak ditemukan = `retry-not-found`; cap 5; cabang grup tetap distribusi) |
| HB-534 (`readMessages` selalu `type: 'read'`) | (b) TES REGRESI | `test/followup-messages.test.mjs` — 2 tes (mengikuti setting `readreceipts` via bus; cache opsi awal) |
| HB-535 (frame awal gagal dekripsi tak menggagalkan connect) | (b) TES REGRESI | `test/followup-client.test.mjs` — 2 tes (frame sampah + hello → `session/handshake-frame-failed`; kontrol bersih lolos) |
| HB-536 (stanza presence/chatstate dibuang diam-diam) | (b) TES REGRESI | `test/followup-presence.test.mjs` — 6 tes (presence + chatstate → `presence.update`; malformed tak melempar; dispose melepas handler) |

### Pemetaan kelas akar masalah — disposisi (a) INVARIAN DESAIN

Setiap baris di bawah mengelompokkan nomor yang **judul entrinya
sendiri** menyebut kelas akar yang sama. Addendum pada nomor yang sama
mewarisi disposisi basisnya kecuali bila fasetnya tercatat terpisah di
seksi lain dokumen ini.

| Kelompok entri | Disposisi | Invarian penutup (bukti tertulis) |
|---|---|---|
| Kelas A — timer/fd/berkas sementara/stream/koleksi bocor atau tanpa batas: HB-346, HB-348, HB-351, HB-352, HB-2026-1112-10, HB-208, HB-432, HB-433, HB-372, HB-386, HB-464 | (a) INVARIAN DESAIN | Invarian A `AGENTS.md` + `resource-budget.md` Bagian 3–4: setiap timer/listener/koleksi punya pemilik tunggal, batas, dan jalur dispose yang mengembalikan nol; berkas sementara dihapus pada jalur dispose cache media |
| Guard bentuk di batas + error terstruktur (judul menyebut deref tanpa guard, TypeError/Error mentah, atau rejection tak tertangani): HB-353, HB-354, HB-356, HB-362, HB-368, HB-376, HB-382, HB-383, HB-384, HB-413, HB-424, HB-427, HB-447, HB-474, HB-451, HB-458, HB-239, HB-317, HB-320, HB-2026-1112-15, HB-2026-1113-227, HB-141, HB-121, HB-268, HB-273, HB-512, HB-2026-1112-22, HB-282 | (a) INVARIAN DESAIN | `AGENTS.md`: setiap dereferensi data wire wajib di-guard bentuknya dulu dan semua kegagalan berbentuk kelas error terstruktur berkode stabil — tidak ada TypeError mentah, tidak ada promise yatim; kelas yang sama sudah dipin tes hunt Gelombang 1 di dokumen ini |
| Sanitasi numerik + guard codec (baca bertanda, header terpotong diam-diam, byte negatif, dimensi/angka tak tervalidasi, atribut non-string jadi frame rusak): HB-385, HB-463, HB-2026-1112-96, HB-468, HB-487, HB-151, HB-403, HB-508 | (a) INVARIAN DESAIN | Aturan HB-410 faset 4 (selalu `Number.isInteger` + rentang) + `wire-codec.md` Bagian 10 (guard decoder) + Bagian 6–7 (atribut wajib bentuk sah); frame/angka di luar rentang ditolak terstruktur, tidak pernah dipotong diam-diam |
| Mesin pairing + validasi material kunci/creds (rantai QR tak berhenti, creds terkorupsi/tertimpa, bundle/keyId tak tervalidasi, error polos): HB-389, HB-419, HB-2026-1114-243, HB-213, HB-125, HB-295, HB-367, HB-168, HB-238, HB-335, HB-201, HB-477, HB-478, HB-480, HB-2026-1112-80, HB-467, HB-302 | (a) INVARIAN DESAIN | Invarian B `AGENTS.md` + `pairing-state-machine.md` Bagian 3–8: mesin keadaan eksplisit (keadaan terminal menghentikan rantai QR), satu titik normalisasi + validasi panjang/bentuk material kunci, penulisan creds atomik + rollback dari snapshot, commit creds hanya sesudah langkah server sukses |
| Pipa pesan — urutan commit/receipt, kunci per-chat, retry terklasifikasi (placeholder dari store, mutex global, retry error permanen, ack optimistis, persist pasca-kirim membalikkan status): HB-349, HB-418, HB-2026-1112-39, HB-438, HB-473, HB-481, HB-343, HB-299, HB-387 | (a) INVARIAN DESAIN | Invarian C `AGENTS.md` + `send-receive-pipeline.md` Bagian 3, 6, 7, 10: urutan dekripsi → commit → receipt terkunci; kunci per-chat berbatas waktu + watchdog, bukan transaksi global; retry berbatas dengan klasifikasi sementara/permanen + dead-letter; jawaban resend dari store |
| Validasi pemetaan identitas (entri tanpa identitas sah meracuni peta, entri balik hilang tak diperbaiki): HB-449, HB-471, HB-415 | (a) INVARIAN DESAIN | Modul identity v3: `link()` memvalidasi jenis alamat (`identity/invalid-link`) dan lookup memverifikasi konsistensi arah balik — keduanya dipin tes hunt Gelombang 1-C (C10–C12) di `test/platform-hunt.test.mjs` |
| Allowlist unduhan/unggahan media (redirect/skema/host sembarang, trik substring host): HB-465, HB-488, HB-423 | (a) + (b) | Kelas yang sama dengan HB-522 yang sudah FIXED: `test/domains.test.mjs` — "downloadMedia refuses non-https urls and foreign hosts before fetching" (trik sufiks host ditolak); skema + host wajib allowlist sebelum fetch |
| Referensi mati + pemotongan diam-diam + polusi prototipe: HB-357, HB-360, HB-436, HB-507, HB-440 | (a) INVARIAN DESAIN | HB-357/HB-360: pemanggilan method tak terdefinisi tidak dapat lolos gerbang build TypeScript strict v3 (`AGENTS.md` gaya kode). HB-436: permukaan star v3 per-pesan tunggal (`ChatsService.starMessage`), tidak ada batch yang bisa terpotong diam-diam. HB-507: state store v3 hidup di `Map`/`BoundedMap`, kunci berbentuk `__proto__` adalah kunci Map biasa. HB-440: isolasi per-item — satu JID rusak ditolak terstruktur, tidak menggugurkan batch |
| Kelas yang ditutup fix follow-up terdahulu (guard in-flight pre-key, daftar host segar, timeout unduhan, laporan gagal palsu, distribusi grup): HB-347, HB-366, HB-392, HB-495, HB-2026-1113-161 | (a) + (b) | HB-347 ← dedupe in-flight HB-528 (`test/followup-client.test.mjs`); HB-366 ← failover host HB-531 (`test/followup-media.test.mjs`); HB-392 ← timeout tersanitasi HB-530 (`test/followup-media.test.mjs`); HB-495 ← commit-sesudah-kirim-terkonfirmasi HB-526 (`test/followup-messages.test.mjs`); HB-2026-1113-161 ← distribusi per-anggota + retry HB-517/HB-518 (`test/messages.test.mjs` — "a failed distribution send is retried and the group message still lands") |

### Sisa belum terpetakan substantif — disposisi (c) DEFERRED, belum terverifikasi

Nomor-nomor berikut TIDAK diklaim tertutup invarian atau tes v3.
Masing-masing tetap hutang verifikasi per-entri; alasannya per
kelompok:

| Kelompok sisa | Disposisi | Alasan deferred |
|---|---|---|
| Semantik store / buffer kejadian lama: HB-359, HB-370, HB-373, HB-379, HB-390, HB-393, HB-394, HB-404, HB-406, HB-411, HB-412, HB-421, HB-425, HB-431, HB-443, HB-460, HB-490, HB-493, HB-509, HB-396, HB-397 | (c) DEFERRED — belum terverifikasi | Store dan buffer kejadian lini lama tidak punya padanan 1:1 di v3 (bus bertipe + store berbatas rancangan sendiri); urutan/konsolidasi per-entri wajib dibuktikan terhadap tes store/bus v3 satu per satu, belum dilakukan |
| Semantik sesi Signal / migrasi identitas PN–LID: HB-262, HB-272, HB-286, HB-336, HB-358, HB-369, HB-371, HB-374, HB-377, HB-380, HB-395, HB-405, HB-409, HB-414, HB-422, HB-453, HB-459, HB-469, HB-472, HB-479, HB-483 | (c) DEFERRED — belum terverifikasi | Menyangkut fakta perilaku sesi/wire yang tidak tercatat di spec v3 (urutan migrasi, kapan sesi boleh dihapus/dibangun ulang); HB-358 berkerabat faset HB-350 yang HELD — tidak diputuskan di sini |
| Isolasi per-item / fallback cache & perangkat: HB-261, HB-355, HB-364, HB-416, HB-420, HB-426, HB-430, HB-437, HB-439, HB-441, HB-442, HB-448, HB-454, HB-461, HB-475, HB-484, HB-485, HB-486, HB-489 | (c) DEFERRED — belum terverifikasi | Pola "satu situs melempar menggugurkan seluruh operasi padahal fallback ada" belum diangkat menjadi invarian tertulis v3; subsistem cache perangkat lama juga tidak dialokasikan (daftar anggota/perangkat adalah pasokan host di v3) — perlu keputusan invarian + tes per situs |
| Bentuk konten/media spesifik: HB-220, HB-252, HB-269, HB-301, HB-321, HB-334, HB-375, HB-381, HB-408, HB-417, HB-457, HB-466, HB-492, HB-498, HB-491 | (c) DEFERRED — belum terverifikasi | Fakta wire persisnya (bit bendera berkas, semantik balasan ranged, ekspansi warna, bentuk kutipan) tidak tercatat di `content-catalog.md` / spec v3; mengarang bentuknya dilarang |
| Permukaan eksperimental / tak dialokasikan: HB-363, HB-450, HB-462, HB-497, HB-499, HB-501, HB-504 | (c) DEFERRED — di luar lingkup v3 saat ini | Method eksperimental lini lama dan ambil-versi-web tidak punya permukaan padanan di v3; bukan stub diam — permukaan itu memang belum dibangun. (Penjaga anti-ban kini terbangun sebagai cooldown WAITING di ReconnectManager, HB-992, kampanye 3.0.14.) |
| Konkurensi/durabilitas pairing & creds: HB-2026-1112-14, HB-2026-1112-38, HB-2026-1112-40, HB-2026-1112-42, HB-2026-1112-78, HB-2026-1112-79, HB-140, HB-365, HB-391, HB-429, HB-444, HB-470, HB-476 | (c) DEFERRED — belum terverifikasi | Menuntut fakta yang belum tercatat: semantik multi-penulis satu folder, fsync/durabilitas, dan tabrakan namespace kunci transaksi — `pairing-state-machine.md` Bagian 8 menetapkan atomik + snapshot, bukan ketiga hal ini |
| Kasus khusus: HB-126 | (c) DEFERRED — riwayat | Ledger sendiri menandainya DITUTUP/FIXED di lini lama; diwarisi sebagai riwayat, tes regresi v3 spesifiknya belum dipin |
| Kasus khusus: HB-338 (addendum situs kebocoran sesi ke log) | (c) DEFERRED — belum terverifikasi | Jalur pencetakan sesi lini lama tidak ada padanannya yang terverifikasi di v3; larangan mencatat material sesi belum menjadi invarian tertulis + tes pin v3 |
| Kasus khusus: HB-361 (hasil verifikasi tanda tangan dibuang) | (c) DEFERRED — belum terverifikasi | Serius dan tercatat apa adanya: belum ada invarian/tes v3 yang memin kewajiban memeriksa nilai balik verifikasi pada situs itu; wajib jadi antrean hunt berikutnya, bukan klaim tertutup |
| Kasus khusus: HB-434 | (c) DEFERRED — nomor struck | Ledger sendiri menandainya STRUCK (duplikat item yang ditahan; nomor dibebaskan) — bukan bug yang harus ditutup, dicatat agar tidak hilang diam-diam |
| Tema chat langsung (delta ekosistem) | (c) DEFERRED — tetap HUTANG | Lihat baris alokasi Fase 2 di atas; investigasi ulang sesi ini tidak menemukan fakta wire baru yang tercatat (tidak ada entri di katalog konten, audit string protokol, maupun inventaris permukaan) — alasan final di laporan sesi, bukan di dokumen ini |

### Ringkasan cakupan sesudah sesi ini (metode judul di atas)

| Ukuran | Sebelum | Sesudah |
|---|---|---|
| Nomor basis berdisposisi (dari 232) | 32 (13,8%) | **232 (100% punya disposisi eksplisit)** |
| Judul entri tercakup baris basisnya (dari 394) | 69 (17,5%) | **394 (100%)** |
| Terpetakan substantif (a)/(a)+(b)/(b) | 32 basis | **132 basis (56,9%)** — 84 (a) murni sesi ini + 5 (a)+(b) + 11 (b) HB-526–536 + 32 baris lama |
| Tetap (c) deferred / belum terverifikasi | — | **100 basis (43,1%; 152 judul)** sesi ini, di luar entri HELD dan faset (c) lama yang statusnya tidak berubah |

### Hutang rekonsiliasi yang dinyatakan terbuka

- **Riwayat FIXED berbentuk bullet belum terhitung dalam denominator
  judul di atas:** seksi-seksi "Fixed in …" di awal ledger menyebut
  **68 nomor unik** (termasuk seri tanggal 2026-1111/1112) yang
  sebagian tidak mempunyai judul `##` sendiri. Mereka belum diberi
  baris satu-per-satu di dokumen ini — jadi terhadap definisi target
  awal dokumen ("252 terbuka + seluruh riwayat FIXED"), dokumen ini
  **belum 100%**; yang 100% adalah cakupan disposisi atas 394 judul.
- Tally proyek (nomor + addenda) dan hitung judul sesi ini belum
  direkonsiliasi; angka tally terakhir yang tercatat di dokumen ini
  adalah sesudah Fase 2 (90 nomor + 182 addenda, next HB-526) ditambah
  follow-up HB-526–536.
- 100 basis (c) di atas adalah antrean verifikasi berikutnya, diurutkan
  ulang per akar masalah — bukan daftar yang boleh dihapus.
