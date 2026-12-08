# Laporan Follow-up Fase 2 — HB-526 s/d HB-536 + Adjudikasi Wiring Media

**Pohon:** `~/workspace/aunucore-v3` (versi paket `0.0.0-local.0`)
**Tanggal:** 28 November 2026
**Pemicu:** Aunu menyetujui perbaikan HB-526 (21:00:48 WIB, opsi widget
"Ya, lanjutkan fix HB-526 sekarang"); sesi memperbaiki seluruh antrean
follow-up pasca-Fase-2. HB-536 (run-1439) mendarat saat sesi berjalan
dan dilipat sebagai item ke-11 atas tambahan scope parent.

**Hasil akhir:**

- `npm run build` — 0 error (ESM + CJS + .d.cts).
- `npm test` — **293/293 tes runtime lulus** (baseline Fase 2: 246/246;
  **+47 tes baru**, semua offline terhadap rig sendiri) + cek resolusi
  tipe konsumen lulus.
- Grep kata terlarang (`baileys|itsliaaa|ourin|whiskeysockets|zapo|
  whatsmeow`, segala kapitalisasi) atas seluruh pohon di luar
  `node_modules`/`dist`: **NIHIL** di luar baris warisan Fase 1 di
  `WORKLOG.md:149-150` (mendokumentasikan pola grep itu sendiri).
- Tidak ada publish, push, remote, koneksi WhatsApp sungguhan, atau
  kredensial sungguhan selama sesi ini.

## Status per item

| Item | Status | Berkas berubah | Tes baru |
|---|---|---|---|
| HB-526 — pesan keluar tanpa konfirmasi pengiriman | **FIXED** | `src/client/client.ts`, `src/kernel/transport/transport.ts`, `src/kernel/transport/ws-transport.ts`, `src/services/messages.ts` | `test/followup-client.test.mjs` (sebagian), `test/followup-messages.test.mjs` (sebagian) |
| HB-527 — tanpa deteksi peer-mati (sesi zombie) | **FIXED** | `src/kernel/transport/ws-transport.ts`, `src/client/client.ts` | `test/followup-client.test.mjs` (2) |
| HB-528 — klien segar tanpa signed/one-time pre-key | **FIXED** | `src/signal/provider.ts`, `src/signal/signal-store.ts`, `src/signal/memory-store.ts`, `src/signal/engine-provider.ts`, `src/client/client.ts`, `src/signal/index.ts` | `test/followup-signal.test.mjs` (6), `test/followup-client.test.mjs` (2) |
| HB-529 — stanza `<notification>` tidak ditangani | **FIXED** | `src/services/notifications.ts` (baru), `src/services/index.ts` | `test/followup-notifications.test.mjs` (8) |
| HB-530 — fetch media tanpa timeout | **FIXED** | `src/services/media.ts` | `test/followup-media.test.mjs` (3) |
| HB-531 — `uploadMedia` hanya `hosts[0]` | **FIXED** | `src/services/media.ts` | `test/followup-media.test.mjs` (3) |
| HB-532 — kegagalan load store mematikan klien permanen | **FIXED** | `src/client/client.ts` | `test/followup-client.test.mjs` (1) |
| HB-533 — retry receipt 1:1 diabaikan | **FIXED** | `src/services/messages.ts` | `test/followup-messages.test.mjs` (sebagian) |
| HB-534 — `readMessages` selalu `type: 'read'` | **FIXED** | `src/services/messages.ts` | `test/followup-messages.test.mjs` (sebagian) |
| HB-535 — frame awal gagal dekripsi tak menggagalkan connect | **FIXED** | `src/client/client.ts` | `test/followup-client.test.mjs` (2) |
| HB-536 — stanza `presence`/`chatstate` dibuang diam-diam | **FIXED** | `src/services/presence.ts` | `test/followup-presence.test.mjs` (6) |
| Adjudikasi wiring media | **BY-DESIGN host** (lihat bawah) | `spec/ledger-coverage.md` (dokumentasi) | — |

Total tes baru: **47** — client 12, messages 9, media 6, signal 6,
notifications 8, presence 6. Setiap tes regresi dibuktikan GAGAL
tanpa fix-nya (revert sementara per item, lalu pulihkan; suite hijau
penuh sesudahnya).

## Ringkasan perubahan per item

### HB-526 — Pesan keluar tanpa konfirmasi pengiriman (FIXED)

`SessionPort` gains `sendNodeTracked?` opsional (probe t1429 memakai
fake port permukaan lama — pemanggilan tanpa syarat akan crash
TypeError); `Transport`/`WsTransport` gains `sendTracked` (resolve di
callback ws sukses, reject `TransportError send-failed` di callback
error). `ClientFacade.sendNodeTracked`: guard not-open
(`SessionError session/not-open`), encode+encrypt jalur sama dgn
`sendNode`, fallback sinkron bila transport tak mendukung
(terdokumentasi); pending-send di-reject `session/transport-closed`
saat transport close dan `end()` (termasuk hardening: transport yg
melempar sinkron tetap settle + reject terstruktur).
`MessagesService.sendOnce`: commit (store.upsert + dedup.set) HANYA
setelah tracked send resolve; reject mengalir ke `sendWithRetry`
(bounded 3) lalu dead-letter (`messages.dead-letter`). Distribusi grup
tetap sinkron (anggaran HB-518). Urutan sesuai spec §6.5.

### HB-527 — Tanpa deteksi peer-mati (FIXED)

`WsTransport` lacak `lastActivityAt` (event `message` + `pong`); tiap
tick keepalive kirim ping, lalu terminate socket bila diam > 3×
interval — tutup sebagai failure-close supaya jalur close + reconnect
berjalan (semantik HB-525). `ClientOptions.keepAliveIntervalMs`
dikabelkan ke factory default transport (default 25000; sanitasi
finite + positif). Peer yg menjawab pong tidak terganggu.

### HB-528 — Klien segar tanpa signed/one-time pre-key (FIXED)

Provider: `ensureIdentity` kini juga membangkitkan signed pre-key
keyId 1 + batch awal 30 one-time pre-key bila belum ada (helper privat
mentah bersama, tanpa rekursi). Kontrak baru
`ownPreKeyBundle({ oneTimeCount, rotateSignedPreKey? })`;
`SignalStore` gains `preKeyIds()`. Klien: `ensurePreKeyUpload()`
sesudah `registered` di `doConnect` DAN `completePairing` (dedupe
in-flight, tak pernah throw — gagal → event baru `prekeys.upload`
`failed`); query count iq `encrypt`, unggah bundle bila count < 30
atau signed pre-key baru; count ≥ 30 → event `sufficient`. Rotasi:
method publik `rotateSignedPreKey()` + timer milik klien (default 24
jam, opsi `signedPreKeyRotationMs`, 0 = mati), dibersihkan di `end()`.
Tes membuktikan klien segar tanpa langkah manual bisa mendekripsi
pkmsg masuk pertama, dan bundle terunggah teramati di rig.

### HB-529 — Stanza `<notification>` tidak ditangani (FIXED)

Service baru `NotificationsService` (name `notifications`):
langganan `onNode('notification')` di `start()` (idempoten, lepas di
`dispose()`), parse terguard per tipe — `w:g2` add/remove/promote/
demote → `group-participants.update`, subject/description →
`groups.update`, request → `group.join-request`, member_tag →
`group.member-tag.update`; `w:chat` → `chats.update`;
`account_sync` dirty → hook opsional `onAppStateDirty(collection)`.
Ack di `finally` selalu bila from+id valid.

### HB-530 — Fetch media tanpa timeout (FIXED)

`MediaServiceOptions.timeoutMs` (default 120000; sanitasi finite + > 0,
clamp batas timer 32-bit); `MediaFetch` init gains `signal`;
`defaultFetch` meneruskan signal; `fetchWithTimeout` di semua
panggilan fetch (upload + download); abort → error terstruktur baru
`service/media-timeout`.

### HB-531 — `uploadMedia` hanya `hosts[0]` (FIXED)

Loop failover atas `[...customUploadHosts, ...conn.hosts]` ter-dedupe;
`refreshMediaConn(true)` paksa tiap kegagalan host; throw hanya bila
semua host gagal (timeout terakhir → `service/media-timeout` apa
adanya; selain itu `service/upload-failed` dgn konteks host terakhir).

### HB-532 — Kegagalan load store mematikan klien permanen (FIXED)

`credsLoaded = true` hanya diset SESUDAH load berhasil di ketiga
jalur sukses `loadCredsOnce`; jalur gagal tidak menandai, supaya
`connect()` berikut mengulang `credsStore.load()`.

### HB-533 — Retry receipt 1:1 diabaikan (FIXED)

Cabang grup (HB-518) dipertahankan persis; cabang non-grup kini
membaca `id`, lookup `store.get(peerChat, id)` (peerChat =
`attrs.from`; berlaku untuk bentuk tanpa `to` maupun routed `to` =
JID kita), kirim ulang lewat jalur kirim dgn `messageId` sama
(enkripsi segar), cap 5 kirim-ulang per pesan; tidak ditemukan / cap
terlampaui → event baru `messages.retry-not-found` (reason
`not-in-store` | `retry-limit`).

### HB-534 — `readMessages` selalu `type: 'read'` (FIXED)

`MessagesService` mengetahui `readreceipts` via opsi
`readReceiptsPrivacy` (cache awal) + langganan `settings.update`
pada bus yg sama (bus memang dibagi antar-service oleh host; fungsi
off dipanggil di `dispose()`); `readMessages` mengirim
`type: 'read-self'` bila cache ≠ `'all'`, default `'read'` bila belum
diketahui.

### HB-535 — Frame awal gagal dekripsi tak menggagalkan connect (FIXED)

`onEncryptedFrame` mengembalikan boolean; loop early-frame di
`runHandshake` melempar `SessionError session/handshake-frame-failed`
bila ada frame gagal atau `failureClose` ter-set — catch `doConnect`
menjalankan attempt-failed + penjadwalan reconnect. Jalur normal tak
berubah.

### HB-536 — Stanza `presence`/`chatstate` dibuang diam-diam (FIXED)

`PresenceService.start()` mendaftarkan `onNode('presence')` +
`onNode('chatstate')` (idempoten, lepas di `dispose()`); parse
terguard: `available`/`unavailable` → `presence.update { id: from,
presences: { [from]: { lastKnownPresence, lastSeen } } }`; chatstate
`composing` (+ media audio → `recording`) / `paused` → pemetaan yg
sama; tipe handshake diabaikan. Echo diri dan `presenceSubscribe`
tidak diubah.

## Putusan adjudikasi wiring media — BY-DESIGN host composition

**Keputusan: komposisi media adalah tanggung jawab host, BUKAN klien.
JANGAN paksa wiring.**

Bukti:

1. `MediaInput` di `message-proto.ts` hanya membawa field pasca-upload
   (`url` + `fileSha256` wajib; `mediaKey`, `directPath`, dll.
   opsional) — TIDAK ada field bytes mentah di `ContentInput` mana
   pun, jadi pipa kirim memang dirancang mengonsumsi deskriptor media
   yg sudah ter-upload.
2. Header `src/services/index.ts`: semua service dibangun eksplisit
   oleh pemanggil dan diregistrasi ke ServiceHost — komposisi adalah
   tugas host untuk SEMUA service.
3. Pola Fase 2 yg konsisten: pemanggil memasok input protokol yg tak
   bisa diperoleh service sendiri (`groupMembers`/`groupPeerBundles`
   pada kirim grup; PollManager mengait via hook `onContent`).
4. FASE2-REPORT menghitung service media sebagai REAL (fetch dapat
   diinjeksi, AES-256-CBC+HMAC) — service-nya lengkap; tidak ada janji
   wiring internal klien di FASE2-REPORT/WORKLOG.

Alur host: `MediaService.uploadMedia(bytes)` →
`{ directPath, url, mediaKey, fileSha256, fileEncSha256 }` → masukkan
ke input konten. Celah didokumentasikan sebagai hutang yg disadari di
WORKLOG (seksi sesi ini) dan `spec/ledger-coverage.md` (seksi
adjudikasi wiring media), bukan hilang. Catatan: `ClientConfigOptions.
customUploadHosts` bertipe `{ hostname: string }[]` sedangkan opsi
service `MediaServiceOptions.customUploadHosts` bertipe `string[]` —
pengkabelan client→service (bila dikerjakan nanti) perlu memetakan
`.hostname`.

## Hutang jujur yg tersisa

- **HB-526 residual:** konfirmasi tulis transport (flush ke buffer OS)
  ≠ receipt server; pelacakan ack per-id pesan TIDAK diimplementasikan
  — bentuk wire ack belum terverifikasi, jadi frame yg ter-flush
  tepat saat peer mati masih bisa hilang tanpa terdeteksi. Yg
  dijanjikan sekarang: kegagalan kirim teramati (retry + dead-letter),
  bukan garansi sampai-ke-server.
- **HB-528 residual:** bentuk bundle iq `encrypt` (count query +
  upload key/registration-id/identity/skey/list) adalah v3-defined,
  bentuk wire belum terverifikasi terhadap server; rotasi signed
  pre-key saat offline hanya mengubah sisi lokal — server tetap
  memegang signed pre-key lama sampai count turun dan unggahan
  berikutnya terjadi (dekripsi tetap jalan karena record lama
  dipertahankan di store).
- **Wiring media:** by-design host (di atas) — tidak ada helper
  komposisi praktis; host harus memanggil upload secara manual sebelum
  mengirim konten media.
- **HB-531 perubahan perilaku:** kegagalan payload (JSON rusak / tanpa
  direct_path) kini memicu failover dan terlipat ke
  `service/upload-failed`, bukan lagi langsung
  `service/invalid-response` seperti kode lama.
- **HB-533:** cap kirim-ulang 5 per pesan memakai `retryCounts` yg
  sudah ada; peer yg membanjiri retry receipt sesudah cap hanya
  mendapat event `retry-not-found` reason `retry-limit`.

## Catatan proses

Dua worker pertama (client-core, messages) terputus oleh daemon
restart tanpa checkpoint di tengah sesi — kode mereka selamat di
pohon; tes messages selamat, tes client ditulis ulang + diverifikasi
oleh worker pengganti terhadap rancangan (satu celah kecil HB-526
ditemukan + diperbaiki dalam verifikasi itu). Tidak ada pekerjaan yg
hilang. Detail per item di `WORKLOG.md` (seksi "Sesi follow-up Fase 2").

## Verifikasi independen (untuk parent)

- `npm run build` → 0 error.
- `npm test` → 293/293 PASS + cek tipe konsumen.
- Re-run probe heartbeat asli t1429–t1437 + t1439 terhadap build ini
  diharapkan membalik dari PROVEN-bug ke FIXED pada tiap item (T1
  kontrol tiap probe tetap lulus; t1432 T2 masih 0 outbound karena
  probe itu tidak mengomposisi service — perbaikan HB-529 hidup di
  `NotificationsService` yg dibangun host, dibuktikan
  `test/followup-notifications.test.mjs`).
