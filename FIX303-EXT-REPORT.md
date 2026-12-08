# Laporan FIX BATCH 3.0.3-EXT — AunuBaileys v3 (`@aunucore/baileys`)

- **Perintah:** Aunu, 1 Desember 2026 ~20:02 WIB — "gabungkan dengan semua tadi dan langsung up" (semua antrean pasca-FIX303 digabung ke 3.0.3) + "di docsjs tambahkan language indonesia" (di luar pohon v3 — bukan bagian laporan ini; ditangani sesi utama).
- **Koordinator batch:** sesi ini. Parent (sesi utama) memverifikasi + menjalankan prosedur publish — **laporan ini tidak mem-publish apa pun**.
- **Pohon sumber:** `~/workspace/aunucore-v3` (v3 tree). Tidak disentuh: publish copy, npm, GitHub, docs, pohon 2.x, ledger/state heartbeat.
- **Scope akhir:** **29 item** (21 awal + item 21 D-0671-D1 + 4 item run-1693 + 3 item run-1694 + 1 item run-1695).
- **Hasil akhir:** **29/29 ditangani — 27 FIXED, 2 PARTIAL, 0 GAGAL.**
- **Suite akhir:** `npm test` **1325/1325 PASS, 0 fail, EXIT 0** (log `/tmp/fix303ext-suite-final.log`). Baseline FIX303 1233 → **+92 tes regresi baru** (tepat sama dengan jumlah tes di file `test/fix303ext-*.test.mjs`).
- **Struktur kerja:** 7 worker paralel per kelompok berkas + 3 perbaikan integrasi koordinator (wiring HB-527 di klien, hash HB-724 di view-once, HB-726). Setiap fix protokol/lifecycle memiliki tes regresi yang gagal tanpa fix-nya (aturan pohon); dua kasus PARTIAL dijelaskan jujur di bawah (keduanya soal fakta wire yang tidak tercatat di sumber mana pun — tidak dikarang).

## 0. Ringkasan eksekutif

Batch ini menutup seluruh antrean pasca-FIX303 yang dilipat Aunu ke 3.0.3, termasuk lima faset lanjutan dari akar HB-698 yang sama (add.2–add.6), tiga addenda yang muncul dari heartbeat selama batch berjalan (HB-698 add.4/5/6, HB-614 add.3, HB-726), dan enam delta fitur (4 scan + 2 chatbridge 1.0.8 + D-0671-D1). Dua item berstatus PARTIAL karena fakta wire-nya tidak tercatat di sumber mana pun — byte field envelope F1 dan query id D-0671-D1 — dan keduanya dicatat eksplisit sebagai hutang, bukan disembunyikan.

Perubahan terbesar per area:

| Area | File sumber utama | Tes regresi baru |
|---|---|---|
| Messages (kirim/terima, lock, retry, receipt) | `src/services/messages.ts`, `src/signal/engine-provider.ts` | `test/fix303ext-messages.test.mjs` — 10 + `test/fix303ext-signal.test.mjs` — 3 + `test/fix303ext-messages2.test.mjs` — 10 |
| Client (pairing, versi, reassembler) | `src/client/client.ts`, `src/client/wa-version.ts` | `test/fix303ext-client.test.mjs` — 6 |
| Transport / noise | `src/kernel/transport/ws-transport.ts`, `src/kernel/session/noise.ts` | `test/fix303ext-transport.test.mjs` — 8 |
| Media / contacts | `src/services/media.ts`, `src/services/contacts.ts`, `src/services/view-once-download.ts` | `test/fix303ext-media.test.mjs` — 14 |
| Store / newsletter / fitur | `src/store/auth-state.ts`, `src/services/newsletter.ts`, `src/services/media-inspect.ts`, `src/services/message-proto.ts`, `spec/content-catalog.md` | `test/fix303ext-store.test.mjs` — 5 + `test/fix303ext-features.test.mjs` — 16 |
| Chatbridge (mention + legacy→native) | `src/services/content.ts`, `src/services/native-flow.ts`, `src/services/message-builder.ts`, `spec/content-catalog.md` | `test/fix303ext-chatbridge.test.mjs` — 20 |
| **Total** | | **92** |

## 1. Messages — HB-698 add.2 s.d. add.6, HB-549, HB-660, HB-609, HB-723, HB-700, HB-614

### 1.1 HB-698 add.2 — watchdog lock menembak pasca-dispose — FIXED
- **Situs:** `src/services/messages.ts` `acquireLock` (timer wait ~:2891 + timer hold ~:2928, keduanya).
- **Perbaikan:** kedua timer raw diganti `setServiceTimer`/`clearServiceTimer` (timer dimiliki service), callback keduanya guard `this.disposed`.
- **Tes:** `HB-698 add.2: the lock HOLD watchdog timer does not emit after dispose()`, `HB-698 add.2: the lock WAIT watchdog timer does not emit after dispose()`.

### 1.2 HB-698 add.3 — distribusi grup selesai pasca-dispose — FIXED
- **Situs:** `src/services/messages.ts` `sendDistributionToMember` (~:1218).
- **Perbaikan:** cek `this.disposed` di kepala loop retry DAN tepat sebelum `sendStanza` (menangkap dispose saat enkripsi in-flight) → `KernelError('messages/disposed', …)`; dead-letter tidak tercatat karena `recordDeadLetter` sudah guard disposed.
- **Tes:** `HB-698 add.3: a group distribution disposed mid-encryption sends no frame and rejects as disposed`.

### 1.3 HB-698 add.4 — kunci terlepas hidup berdampingan pasca-restart — FIXED
- **Situs:** `src/services/messages.ts` `dispose()` + `start()` + `acquireLock`/`enqueueReceive`.
- **Perbaikan:** guard generasi/epoch sudah ada di pohon dari paruh pertama batch ini (O-1694-G: `generation` di `LockEntry`/`ReceiveQueueEntry`, `private generation = 0`, `dispose()` `generation += 1`) — diverifikasi dengan probe-equivalent, lalu dilengkapi: waiter yang bangun pada entri basi keluar dari rantai terlepas dan antre ulang pada entri generasi kini; stanza parkir yang bangun pada entri basi di-`enqueueReceive` ulang; holder pra-dispose ditutup dengan threading generasi (`LockHandle.generation` → `send()` → `sendWithRetry` → `sendOnce`, dicek bersama cek disposed — lihat §1.8).
- **Tes:** `HB-698 add.4: a lock waiter parked across dispose+restart never holds a detached lock`, `...a stanza parked across dispose+restart is never handled concurrently...`, + kontrol serialisasi tanpa dispose.
- **Catatan:** dengan add.6 (§1.9), waiter parkir saat dispose gagal cepat dan tidak pernah mencapai cabang re-queue; cabang itu tinggal second line untuk waiter yang turn-nya jatuh tepat saat dispose+restart mendarat, dan untuk jalur terima. Stanza parkir yang di-re-queue mendarat di belakang stanza yang tiba selama jendela dispose — serialisasi pulih, urutan kedatangan ketat lintas batas tidak dipulihkan.

### 1.4 HB-698 add.5 — `sendOnce` tanpa cek disposed pasca-encrypt — FIXED
- **Situs:** `src/services/messages.ts` `sendOnce` (:1083-1240); `sendStanza` (:1036-1044) tanpa cek; `sendWithRetry` (:1058) cek hanya `attempts > 0`.
- **Perbaikan:** cek `disposed` ATAU generasi kunci basi sesudah encrypt, sebelum `sendStanza` (pola yang sama dengan add.3). Caller mendapat `messages/disposed`, tanpa frame, tanpa dead letter (dead letter untuk `messages/disposed` juga ditekan di `sendWithRetry` agar konsisten pasca-restart).
- **Tes:** `HB-698 add.5: a message encrypted while the service is disposed sends no frame and rejects as disposed`.

### 1.5 HB-698 add.6 — dispose meng-clear wait-timer tanpa settle — FIXED
- **Situs:** `src/services/messages.ts` `dispose()` (:801-823) meng-clear SEMUA serviceTimer termasuk wait-timer `acquireLock` (:3103-3121).
- **Perbaikan:** `dispose()` kini settle semua waiter `acquireLock` yang parkir (`lockWaitRejects` — Set reject function, didaftar saat race dibuat, dihapus saat wait settle) dengan `messages/disposed` SEBELUM meng-clear `serviceTimer`. Waiter gagal cepat, bukan menggantung sampai holder settle.
- **Tes:** `HB-698 add.6: dispose() settles a parked lock waiter with messages/disposed instead of hanging it` (gagal <1 dtk vs bound 5 dtk, 0 watchdog).

### 1.6 HB-549 add.3 — gerbang retry grup membuang receipt LID — FIXED
- **Situs:** `src/services/messages.ts` `handleGroupRetryReceipt` (:2702/:2708).
- **Perbaikan:** requester dikanonikalisasi sekali via helper baru `canonicalPeerId()` (= `peerIdFromJid(canonicalJid(jid))`, pola sama dengan cabang 1:1 di :2450); dipakai untuk injeksi bundle, gerbang `record.members/previousMembers`, dan `retryKey`.
- **Tes:** `HB-549 add.3: a group retry receipt from the requester's LID form is answered for a PN-recorded member` + kontrol requester asing tetap dibuang.

### 1.7 HB-549 add.4 — kirim grup LID-only melempar `messages/no-session` — FIXED
- **Situs:** `src/services/messages.ts` `sendDistributionToMember`/`ensureGroupDistribution` (~:1190/:1224).
- **Perbaikan:** pencarian sesi memakai `canonicalPeerId(member)`; `ensureGroupDistribution` juga memakai `canonicalPeerId` untuk self-skip, filter pending, dan record `delivered`.
- **Tes:** `HB-549 add.4: a group send to a LID-only member encrypts under the live PN session`.

### 1.8 HB-660 add.1 — kegagalan tulis store membuang plaintext — FIXED
- **Situs:** `src/signal/engine-provider.ts` (`cipher.storeRecord` ~:1398 di dalam try decrypt; grup `saveSenderKeyState` ~:1939) + `src/services/messages.ts:320` `PRE_DECRYPT_VALIDATION_CODES`.
- **Perbaikan:** jalur 1:1 — `storeRecord` dipindah keluar dari try-decrypt (winnerKey/plaintext ditetapkan dulu), kegagalannya di-retry sekali lalu disurfacing terpisah; jalur grup — `saveSenderKeyState` sama, setelah plaintext dihitung. Plaintext tetap dikembalikan; error store disurfacing via seam host baru `EngineSignalProviderOptions.onStoreFailure` dengan kode terstruktur baru `signal/store-failed` (helper `retryStoreWrite`, tidak pernah throw — callback host yang throw pun diabaikan agar plaintext tidak hilang; pola retry-sekali meniru pin-commit HB-660). `messages.ts`: `'signal/store-failed'` ditambahkan ke `PRE_DECRYPT_VALIDATION_CODES` sehingga tidak terhitung `noteDecryptFailure`. Alternatif "lempar store-failed dari decrypt" ditolak karena plaintext akan hilang di lapisan messages (tak ter-commit).
- **Tes:** `HB-660 add.1: a failing session-record write after a 1:1 decrypt…`, `HB-660 add.1: a failing sender-key state write after a group decrypt…`, kontrol korupsi grup tetap `signal/decrypt-failed`, `HB-660 add.1: signal/store-failed never counts towards escalation…`.
- **Koreksi tes oleh koordinator:** tes kontrol awal membalik byte terakhir badan JSON envelope grup — itu hanya membuktikan guard struktural (`signal/invalid-ciphertext`), bukan decrypt. Tes diperbaiki membalik byte di dalam field `ciphertext` (envelope tetap valid) sehingga mencapai kegagalan kriptografis. Perilaku sumber sudah benar; yang salah tesnya.

### 1.9 HB-609 add.4 — redelivery pesan gagal-parse terhitung decrypt failure — FIXED
- **Situs:** `src/services/messages.ts` `noteParseFailure` (~:1613-1618).
- **Perbaikan:** koleksi bounded baru `parseFailedIds` (`BoundedMap`, batas 1000, eviksi oldest-first tertulis — invarian A), kunci `chat\ncanonicalSender\nid` via `parseFailureKeyOf`. `noteParseFailure` mencatat id; di situs catch decrypt, redelivery id yang tercatat dialihkan ke jalur non-counting (`noteValidationFailure`: emit saja) sebelum `noteDecryptFailure`.
- **Tes:** `HB-609 add.4: redeliveries of a parse-failed message never count as decrypt failures` (1 parse-fail + 3 redelivery decrypt-fail = tanpa eskalasi/reset; kontrol id baru tetap eskalasi + reset).

### 1.10 HB-723 — receipt grup inbound kehilangan id per-partisipan — FIXED
- **Situs:** `src/services/messages.ts` `emitReceiptUpdate` (:2347).
- **Perbaikan:** bila ada anak `<participants>`, emit SATU event `message-receipt.update` berisi satu receipt per anak yang well-formed (`messageId` dari atribut `message_id`, `participant` dari atribut `key`, `type` dari stanza; entri cacat di-skip via guard, tak pernah di-deref); tanpa anak itu (atau tanpa entri valid) perilaku lama dipertahankan persis.
- **Tes:** `HB-723: a group receipt with a <participants> child emits one receipt per participant` + kontrol tanpa `<participants>`.

### 1.11 HB-700 main — commit-failed berantai menjadi reset sesi sehat — FIXED
- **Situs:** `src/services/messages.ts` `handleIncoming` commit (`store.upsert`, tanpa try/catch) + `enqueueReceive` catch-all.
- **Perbaikan:** rantai terkonfirmasi identik dengan HB-609 add.4, jadi perluasan bounded tracking adalah perbaikan bersih: `commitFailedIds` (BoundedMap, 1000, berbagi kunci `uncommittedMessageKeyOf` yang sama; konstanta diganti nama `PARSE_FAILURE_ID_LIMIT` → `UNCOMMITTED_MESSAGE_ID_LIMIT`). `handleIncoming` mencatat id saat `store.upsert` melempar; situs decrypt-failure memeriksa `parseFailedIds` ATAU `commitFailedIds` → `noteValidationFailure` (disurface, tidak dihitung). Invarian C utuh: pesan tetap tidak ter-commit dan tanpa receipt.
- **Tes:** `HB-700: redeliveries of a commit-failed message never escalate or reset the healthy session` (commit-failed 1×, 3 redelivery decrypt-failed, 0 eskalasi, 0 reset, 0 retry receipt, lalu teks sehat commit + receipt) + kontrol genuine-failures tetap eskalasi/reset.

### 1.12 HB-614 add.3 — cap retry receipt 1:1 dibakar SignalError tanpa frame — FIXED
- **Situs:** `src/services/messages.ts` `handleRetryReceipt` cabang 1:1 (:2726) vs grup (:2973).
- **Perbaikan:** cabang 1:1 kini `if (isPreSendFailure(code) || err instanceof SignalError)` — sama dengan cabang grup. SignalError dari encrypt terbukti pre-frame (frame hanya pergi via `sendStanza` yang melempar Transport/Session, bukan Signal), jadi cap di-rollback + dead letter yang baru dibuat di-drop.
- **Tes:** `HB-614 add.3: a 1:1 retry re-send that fails in encrypt does not burn the retry cap` (6 receipt berurutan → 6 receipt-failed, 0 retry-limit, 0 dead letter, 0 frame tambahan). Catatan: receipt harus di-inject berurutan — cap di-charge sinkron per receipt dan di-rollback asinkron sesudah re-send gagal, jadi burst akan membaca count yang belum di-rollback (perilaku yang sama di cabang grup).

## 2. Client — HB-685 add.1, HB-721, HB-722, HB-726

### 2.1 HB-685 add.1 faset 1 — `finishPairing` save mentah tanpa timeout — FIXED
- **Situs:** `src/client/client.ts` `finishPairing` (~:966).
- **Perbaikan:** save mentah diganti `await this.saveCredsBounded(normalized)` — metode baru `ClientFacade.saveCredsBounded()` (`Promise.race` save vs timer `credsLoadTimeoutMs`, budget yang sama persis dengan jalur lain). Timeout melempar `SessionError('creds-save-timeout', …)` yang oleh catch yang sudah ada dibungkus menjadi `session/creds-save-failed` (perilaku retry-di-`validating` tidak berubah). Timer selalu di-clear + `unref`, promise yang kalah tetap ter-handler oleh race (tak ada promise yatim).
- **Tes:** `HB-685 add.1: completePairing settles with creds-save-failed when the store save never settles`.

### 2.2 HB-721 — resolusi versi dimemoisasi seumur klien — FIXED
- **Situs:** `src/client/client.ts` `resolvePayloadOptions()` (`this.versionResolution ??=`, :1647-1661); `resetPairing()` (:1013-1025).
- **Perbaikan:** `resetPairing()` kini menetapkan `this.versionResolution = undefined` setelah `transition('reset')`, sehingga koneksi berikutnya me-resolve ulang versi.
- **Tes:** `HB-721: resetPairing clears the memoized version resolution — the next connect re-resolves`.

### 2.3 HB-722 — komponen versi pin tak disanitasi — FIXED
- **Situs:** `src/client/wa-version.ts` `fetchLatestBaileysVersion` (:170) + `fetchLatestWaVersion` (:186-196).
- **Perbaikan:** helper baru `isSaneVersionComponent` (`Number.isSafeInteger` + `>= 0`, konsisten dengan jalur sw.js) dan `isSaneVersion` (array 1–8 komponen, semua sane). `fetchLatestBaileysVersion`: komponen pin disanitasi; komponen teracun → `fallbackLatest()` (`isLatest:false`). `fetchLatestWaVersion`: seluruh badan dibungkus try/catch → fallback (kontrak "Never throws" ditegakkan), kandidat difilter `isSaneVersion` sebelum `reduce`/`compareVersions`.
- **Tes:** 3 tes HB-722 (pin di luar safe-integer → bundled floor; pin teracun + sw.js sehat → nilai live menang tanpa throw; pin teracun satu-satunya sumber → bundled floor tanpa throw).

### 2.4 HB-726 — timer reassembler basi menutup transport baru — FIXED (koordinator)
- **Situs:** `src/client/client.ts` `doConnect` (:1327) mengganti `this.reassembler = this.createReassembler()` TANPA dispose reassembler lama; `FrameReassembler.dispose()` (`src/kernel/session/noise.ts` :252) TIDAK PERNAH dipanggil di seluruh `src`.
- **Perbaikan:** `doConnect` kini `this.reassembler.dispose()` sebelum penggantian (dispose idempotent — timer deadline 30 dtk milik reassembler lama tidak lagi menembak dan menutup transport baru yang sehat). `end()` juga `this.reassembler.dispose()` tepat sesudah `this.ended = true` (tidak ada timer yang hidup lebih lama dari klien). Sengaja TIDAK di `onTransportClosed` — handler itu tanpa guard identitas transport, berisiko mematikan reassembler baru bila close event lama tiba telat. Opsi baru `ClientOptions.partialFrameTimeoutMs` (disanitasi: undefined = default 30 dtk, 0 = nonaktif, positif di-clamp ke rentang timer 32-bit) diteruskan ke `createReassembler()`.
- **Tes:** `HB-726: a partial frame followed by a reconnect does not let the old reassembler timer close the new transport` (partial frame → drop → reconnect → tunggu melewati deadline lama → connectCount tetap 2, transport tetap open). **Diverifikasi gagal tanpa fix:** dengan baris dispose di-`doConnect` di-revert sementara, tes gagal (connectCount 3); sesudah dipulihkan, 6/6 tes client lulus.

## 3. Transport / noise — HB-527 add.1 — FIXED

- **Situs:** `src/kernel/transport/ws-transport.ts` + `src/kernel/session/noise.ts` `FrameReassembler` (:122-169).
- **Perbaikan (dua lapis):** `FrameReassembler` — konstanta `DEFAULT_PARTIAL_FRAME_TIMEOUT_MS = 30_000` + `sanitizePartialFrameTimeoutMs()` (non-finite/negatif → default, `0` menonaktifkan, positif di-clamp ke rentang timer 32-bit); opsi `FrameReassemblerOptions` (`partialFrameTimeoutMs`, `onPartialFrameTimeout`); `push()` memelihara deadline berjangkar di byte parsial pertama (chunk drip-feed tidak memperpanjang), frame yang selesai di dalam budget mendisarm timer; `expirePartialFrame()` membuang byte parsial + melaporkan `SessionError` `'frame-reassembly-timeout'` (`fatal: true`) lewat callback bila terdaftar, bila tidak dilempar sekali oleh `push()` berikutnya; `dispose()` baru + getter `partialTimeoutPending`; `reset()` membersihkan timer. `WsTransport` — opsi `partialFrameTimeoutMs` (default 30 dtk); metode `notePartialFramePending(pending)`: `true` mengarm timer stall one-shot berbasis deadline absolut (panggilan berulang tidak memperpanjang), `false` mendisarm; saat menembak: `emitError(TransportError 'partial-frame-timeout')` + `socket.terminate()`; dibersihkan di handler socket-close, `close()`, `dispose()`.
- **Wiring koordinator:** `src/client/client.ts` — `createReassembler()` kini mendaftarkan `onPartialFrameTimeout` yang meniru jalur fatal `onTransportData` (rejectFrameWaiter + `failureClose = true` + `transport.close()`); `syncPartialFrameSignal()` memberitahu transport bila ada partial pending (guard struktural — transport tanpa hook dilewati; deadline reassembler tetap membatasi wedge sendiri). `DEFAULT_PARTIAL_FRAME_TIMEOUT_MS`/`FrameReassemblerOptions` belum di-re-export di `src/kernel/session/index.ts` (di luar file tugas worker; tes tidak bergantung padanya).
- **Tes (8):** expiry fatal + drop bytes; tanpa callback melempar di push berikutnya; drip-feed tidak memperpanjang deadline; frame lengkap dalam budget tidak pernah kedaluwarsa; partial + pong berkala menutup sesi dalam batas (regresi utama); frame lengkap + pong tanpa partial membiarkan sesi open; dispose()/reset() membersihkan timer (reassembler + transport).

## 4. Media / contacts — HB-591 add.3, HB-710 add.1, HB-683 add.1, HB-714 add.1, HB-724, F2

### 4.1 HB-591 add.3 — fallback `onWhatsApp` membuat JID hantu — FIXED
- **Situs:** `src/services/contacts.ts` `onWhatsApp` (:149-160) vs jalur query (:110).
- **Perbaikan:** normalisasi fallback kini memotong `@` lalu `:` lebih dulu, baru strip non-digit — persis jalur query: `(number.split('@')[0]?.split(':')[0] ?? '').replace(/\D/g, '')`. `'6281234567890:19'` menghasilkan JID yang sama dengan verdict server.
- **Tes:** 2 tes (device-suffixed dijawab server → tepat satu entri; tak terjawab → satu entri unverified ternormalisasi).

### 4.2 HB-710 add.1 — error mentah fase-body lolos dari unduh single-attempt — FIXED
- **Situs:** `src/services/media.ts` `fetchDownload` (:831-840).
- **Perbaikan:** blok body kini `try/catch/finally` — rejection mentah fase-body (`readBoundedBody`) dibungkus menjadi `KernelError 'service/download-failed'`; error terstruktur (media-timeout, media-too-large, MAC, hash) mempertahankan kodenya sendiri agar tidak ter-masker / tidak ikut failover.
- **Tes:** 2 tes (jalur url + jalur mediaHost).

### 4.3 HB-683 add.1 — set `skipped` unggah tak pernah dibersihkan — FIXED
- **Situs:** `src/services/media.ts` `uploadMedia` (`skipped` :645/:670; `refreshMediaConn(true)` :756).
- **Perbaikan:** setelah `refreshMediaConn(true)` berhasil mengganti conn, ditambah `skipped.clear()` — host yang diskip karena limit conn lama dievaluasi ulang terhadap limit conn baru.
- **Tes:** `HB-683 add.1: a host skipped for a low limit is retried when the refreshed conn raises its limit`.

### 4.4 HB-714 add.1 — error transport fase-body unggah jadi `invalid-response` terminal — FIXED
- **Situs:** `src/services/media.ts` `uploadMedia` inner catch (~:694-707).
- **Perbaikan:** fase baca dan fase parse dipisah. `readBoundedBody` tidak lagi dibungkus catch-all: KernelError (timeout/too-large) lolos dengan kodenya, rejection mentah lolos apa adanya ke outer catch → diperlakukan sebagai kegagalan host per-attempt (lastError / failover / akhirnya `service/upload-failed`). Hanya `JSON.parse` atas body yang terbaca lengkap yang menjadi terminal `service/invalid-response` (tes HB-714 lama tetap berlaku).
- **Tes:** 2 tes (raw body failure di host pertama → failover ke host berikut; di semua host → `service/upload-failed`, bukan invalid-response).

### 4.5 HB-724 — media tak-terenkripsi tak bisa diunduh — FIXED
- **Situs:** `src/services/media.ts` `DownloadRequest` (:287-293) + `downloadMedia` + `fetchDownload`.
- **Perbaikan:** `DownloadRequest` kini membawa `fileSha256?` + `fileEncSha256?`; `mediaKey` menjadi opsional. Hash yang disuplai divalidasi bentuknya (Uint8Array 32-byte, selain itu `service/invalid-request`, tanpa fetch). Bila kedua hash sama (tak terenkripsi): mediaKey tidak diwajibkan, blob diunduh sebagai plaintext TANPA derive/decrypt, dan diverifikasi sha256 terhadap `fileSha256` — mismatch = `KernelError 'service/media-hash-mismatch'` (kode baru, analog `service/media-mac-mismatch`; properti blob sehingga tidak failover). Jalur terenkripsi (hash tak sama) tidak berubah.
- **Wiring koordinator:** `src/services/view-once-download.ts` `downloadMedia` kini meneruskan `fileSha256`/`fileEncSha256` dari `ImageInput`/`VideoInput` (message-proto.ts sudah membawa kedua field) ke `DownloadRequest`, agar unduhan view-once tak-terenkripsi ikut memakai jalur plaintext.
- **Tes:** 5 tes (plaintext tanpa mediaKey via url; via directPath/failover; hash mismatch ditolak; kontrol terenkripsi hash-tak-sama tetap decrypt roundtrip; kontrol hash malformed ditolak).

### 4.6 F2 (scan) — tipe unduh media "Group History" — FIXED
- **Situs:** `src/services/media.ts` `MediaType` + `HKDF_INFO` (:27-38).
- **Perbaikan:** tipe unduh baru `'group-history'` dengan fragmen HKDF `'Group History'`, sehingga string info hasil derive persis `WhatsApp Group History Keys` (pola derive yang sama dengan tipe lain). Tanpa entri `MEDIA_PATH`, jadi upload tetap `service/unsupported` seperti product/thumbnail; download berfungsi penuh.
- **Tes:** `F2: group-history media decrypts with keys derived from the group-history info string` + kontrol MAC-mismatch untuk blob dengan info string lain.
- **Catatan:** pemetaan dari jenis pesan ke tipe unduh berada di `src/services/media-inspect.ts` (`MEDIA_KEYS`/`findMedia`) — di seluruh pohon saat ini belum ada bentuk pesan bundle riwayat grup (pencarian `MessageHistoryBundle`/`messageHistory` nihil), jadi pemetaan inspect tidak bisa ditambahkan secara bermakna; bila parser pesan nanti menghasilkan node bundle itu, tambahkan entri ke `MEDIA_KEYS` yang memetakan ke `'group-history'`.

## 5. Store / newsletter / fitur — HB-725, O-1690-A, F1 (scan), D-0671-D1

### 5.1 HB-725 — `enforceCap` mengusir kunci yang baru disimpan — FIXED
- **Situs:** `src/store/auth-state.ts` `enforceCap` (~:510-538) + kelima situs save (`savePreKey`, `saveSignedPreKey`, `saveSession`, `savePeerIdentity`, `saveSenderKeyState`).
- **Perbaikan:** (a) `enforceCap` menerima `protectedFullKey` (kunci yang baru disimpan) dan mengecualikannya dari kandidat korban pada panggilan itu; (b) seluruh badan `enforceCap` dibungkus try/catch — kegagalan eviksi (list/delete/assertOpen) ditelan, tidak pernah menggagalkan save yang sudah tersimpan; (c) surfacing disamakan dengan pola `src/signal/memory-store.ts` tanpa breaking change: opsi baru `AuthStateOptions.onEvict` (divalidasi fungsi, selain itu `config/invalid-eviction-hook`), tipe baru `AuthStoreEvictionKind`/`AuthStoreEviction` (key = inner key tanpa prefix, tanpa materi kunci), method baru `AuthState.evictionCounts()`. Hook yang throw ditelan setelah hitungan dicatat — persis pola memory store.
- **Tes:** 5 tes (just-saved record yang mengurut pertama TIDAK dieviksi; just-saved pre-key id terkecil; eviction failure tidak menggagalkan save; throwing onEvict hook tidak merusak save; non-function onEvict = structured config error).

### 5.2 O-1690-A — rotasi query-id metadata newsletter — FIXED
- **Situs:** `src/services/newsletter.ts` `getNewsletterMetadata` + konstanta `METADATA_QUERY_ID_ROTATION`.
- **Perbaikan:** rotasi dari ledger run-1138 (~19611–19622): `6563316087068696` → `6620195908089573` → `27456920720571478`, dicoba berurutan; kegagalan transport/mex MAUPUN parse pada satu id lanjut ke id berikutnya; id tak berbentuk digit murni (`/^[0-9]+$/`) tidak pernah dikirim; bila semua gagal, error terakhir yang dilempar. `newsletterJidFromInvite` sengaja tidak diubah (di luar scope item).
- **Tes:** 4 tes (fallback id ke-2, fallback id ke-3, primary sukses tanpa fallback, semua gagal → reject sesudah 3 percobaan).

### 5.3 F1 (scan) — envelope `lottieStickerMessage`/`audioStickerMessage`/`groupMentionedMessage`/`spoilerMessage` — FIXED tingkat record, byte PARTIAL
- **Situs:** `src/services/media-inspect.ts` `WRAPPER_KEYS` (:67-76) + `src/services/message-proto.ts` + `spec/content-catalog.md`.
- **Perbaikan:** `WRAPPER_KEYS` +4 envelope; `spoilerMessage` menandai `spoiler: true` (set `SPOILER_WRAPPERS`, sejajar `VIEW_ONCE_WRAPPERS`); `findMedia` mengklasifikasi lottie/audio-sticker yang membawa field media langsung sebagai `sticker`; `message-proto.ts`: konstanta ekspor `MESSAGE_ENVELOPE_KEYS` + fungsi ekspor `unwrapMessageRecord` (bounded `MAX_CONTENT_DEPTH`, cycle-guarded, tidak throw pada data wire). Spec-first: entri F1 di `spec/content-catalog.md` mengikuti format tetangga (tabel kolom wajib + vektor `envelope-f1-unwrap` tingkat record).
- **PARTIAL — jujur:** nomor field byte keempat envelope tidak tercatat di sumber pohon mana pun, jadi decode/encode byte tidak dikarang (preseden D-1506-A); yang diperbaiki adalah jalur unwrap + klasifikasi tingkat record. Status vektor dinyatakan **PARTIAL / belum ada vektor byte** di katalog. Bila nomor field tercatat nanti, tinggal tambah decode byte-nya.
- **Tes:** unwrap+ready untuk lottie/audio-sticker/group-mentioned, spoiler flag, klasifikasi langsung lottie, `unwrapMessageRecord` tunggal + bersarang.

### 5.4 D-0671-D1 — `fetchInsights` + `fetchPendingInvites` newsletter — PARTIAL
- **Situs:** `src/services/newsletter.ts` (baru) + `spec/content-catalog.md`.
- **Perbaikan:** `NewsletterService.fetchInsights(jid, metrics: (number|string)[])` — metric id dikirim sebagai string (angka di-trunc lalu di-stringify, sesuai F3), variabel `{ newsletter_id, metric_ids }`; parser ekspor `parseNewsletterInsights` + tipe `NewsletterInsight`. `NewsletterService.fetchPendingInvites(userId, country, limit?)` — variabel `{ user_id, country, limit }`, limit disanitasi `sanitizeLimit(…, 25, 100)`; parser ekspor `parseNewsletterPendingInvites` + tipe `NewsletterPendingInvite`. Data path undangan `xwa2_newsletter_admin` tercatat di ledger run-0671. Keduanya: validasi batas `service/invalid-request`, respons malformed → `service/invalid-response`, koleksi dibatasi (256 / 1024).
- **PARTIAL — jujur:** query id khusus kedua operasi tidak tercatat di ledger/spec/sumber mana pun — dipakai query id metadata tercatat (`6563316087068696`) dengan penyimpangan yang didokumentasikan eksplisit di kode + entri katalog D-0671-D1 (preseden D-1504-A yang sama). Bila query id asli tercatat nanti, tinggal ganti satu konstanta pemakaian.
- **Tes:** stringify metric ids di payload terkirim + parse, malformed → `service/invalid-response` (kedua method), validasi request, user id + country + limit (sanitasi 500→100, bawaan 25).

## 6. Chatbridge — F1 reconcileMentions + F2 legacy→native-flow — FIXED

Referensi dibaca statis dari `~/workspace/aunubaileys-tools/heartbeat-tmp/run-1693/farm/chatbridge/v108/` (`lib/Socket/messages-send.js`, `lib/Utils/messages.js`); **tidak ada kode yang di-porting** — implementasi ditulis ulang dari fakta protokol dengan struktur/nama v3 sendiri. Tidak ada nama pihak ketiga di kode/komentar/spec/tes.

### 6.1 F1 — rekonsiliasi mention PN↔LID saat kirim — FIXED
- **Situs:** `src/services/content.ts` (`reconcileMentions`, `MentionReconciler`, wiring `buildOutgoing`) + hook `src/services/messages.ts` `sendOnce` (koordinator via worker messages).
- **Perbaikan:** `reconcileMentions(content, identity, format = 'pn')` — satu pass, murni: daftar `mentions` + `@digit` pada teks (extendedText, caption media, `bodyText`/`headerTitle` interaktif, `contentText` buttons, `description`/`title` list, `text` a2ui) ditulis ulang ke bentuk target (`pn` baku / `lid` / `keep`) memakai `IdentityMap` yang sudah ada (`pnFor`/`lidFor`). Tanpa pemetaan → dipertahankan (fail-open). `@digit` tanpa daftar eksplisit jadi sebutan otomatis via tebakan panjang digit (≥14 → LID, kurang → PN); bila daftar eksplisit ada, `@digit` orang tak dikenal dibiarkan. Teks biasa `{ text }` tidak disentuh; wrapper `forward` direkonsiliasi di dalamnya (cap kedalaman 4). `MentionReconciler` — `reconcile(content, chatJid?, format?)` + `dispose()`: pass tunggal + refresh partisipan grup (callback sinkron `refreshGroupParticipants`, diharapkan memanggil `linkAltClaim`) bila pemetaan belum lengkap, dibatasi 1×/10 menit per grup (`BoundedMap`, maks 1024 grup, jam injeksi untuk tes). Callback yang melempar = fail-open. `BuildOutgoingOptions` baru: `mentionReconciler?`, `chatJid?`, `mentionFormat?`. `buildOutgoing` menjalankan rekonsiliasi di dalam try/catch fail-open; tanpa reconciler, perilaku lama dipertahankan persis. Hook `sendOnce`: meneruskan `mentionReconciler` (satu instance per service dari `port.identity`), `chatJid: target`, `mentionFormat` (opsi `SendOptions` baru, default `'pn'`). **Tanpa refresh callback grup**: `messages.ts` tidak punya metadata grup yang murah (satu-satunya sumber grup adalah service groups yang tidak terjangkau dari sini) — tercatat di komentar; mapping tak lengkap mempertahankan bentuk caller. `MentionReconciler` sengaja tidak di-dispose di `dispose()` service (hidup sepanjang instance; throttle-nya bounded) — men-dispose-nya akan membuat `reconcile()` melempar pasca-restart dan rekonsiliasi mati diam-diam via fail-open.
- **Tes (10 + 1 hook):** LID→PN di daftar + teks via `buildOutgoing`; mention tak terpetakan dipertahankan; `@digit` otomatis ditebak panjangnya; `@digit` tak dikenal dengan daftar eksplisit dibiarkan; format `lid` + `keep` + format buruk ditolak terstruktur; refresh grup sekali + throttle 10 menit (jam palsu); tanpa refresh untuk 1:1; teks biasa + forward; reconciler yang melempar = fail-open; vektor katalog `mention-reconciled-pn`; hook: `FIX303-EXT item 23 (send hook): LID mentions are rewritten to PN on send`.

### 6.2 F2 — konversi otomatis legacy→native-flow saat kirim — FIXED
- **Situs:** `src/services/native-flow.ts` (`convertLegacyInteractive`, `isLegacyInteractiveContent`) + wiring `src/services/content.ts` `buildOutgoing` + `src/services/message-builder.ts` (`buildForBuilder` mem passing `legacyInteractive: true`) + hook `src/services/messages.ts` `sendOnce` + `spec/content-catalog.md`.
- **Perbaikan:** `convertLegacyInteractive(content)` — `{buttons}` → `{interactive}` dengan tombol `quick_reply` (`paramsJson {"display_text","id"}`); `{list}` → `{interactive}` dengan satu tombol `single_select` (`paramsJson {"title":buttonText,"sections":[{title,highlight_label:"",rows:[{header:"",title,description,id:rowId}]}]}`); judul/isi/kaki/sebutan/kutipan dibawa serta. Kind lain lewat tanpa perubahan (referensi sama). Input malformed → `KernelError` `content/legacy-interactive-invalid` (bukan drop diam-diam). `BuildOutgoingOptions.legacyInteractive?`: `false` = konversi di `buildOutgoing` (setelah itu rekonsiliasi F1 jalan di atas kartu hasil konversi); `true`/default = pertahankan bentuk warisan. `relayOutgoing` mempertahankan warisan secara default (relay harus setia pada bentuk asal). Hook `sendOnce`: meneruskan `legacyInteractive: false` kecuali `SendOptions.legacyInteractive === true` (opsi opt-out baru); bila build ber-shim melempar, dibangun ulang tanpa shim (fail-open — persis seperti sebelum hook); bila build polos juga melempar, error itu yang naik.
- **Keputusan default (penting):** default `buildOutgoing` adalah **pertahankan**, bukan konversi — dua tes yang sudah dipin akan pecah bila default-nya konversi (`phase2-builder.test.mjs` ButtonV2 `build()` harus byte-identik dengan vektor golden warisan; `fix303-messages.test.mjs` HB-616 add.2 byte `build()` harus sama dengan byte `send()`). Keputusan default-konversi ditaruh di lapisan kirim (`messages.ts`), sementara builder/relay tetap setia pada bentuk yang dibangun/diterima.
- **Batasan jujur:** bentuk template tidak punya bentuk masukan v3 (`ContentInput` tidak mengenal kunci template), jadi tidak ada yang bisa dikonversi untuk template; bila bentuk masukan template ditambahkan kelak, converter di `native-flow.ts` yang diperluas. Sama untuk varian reminder/gallery (berasal dari tombol template).
- **Tes (10 + 1 hook):** buttons→quick_reply dan list→single_select via `buildOutgoing` + parse; `legacyInteractive: true` dan default mempertahankan warisan; `relayOutgoing` mempertahankan warisan; passthrough kind non-legacy; input malformed ditolak terstruktur; kartu hasil konversi lolos `prepareNativeFlowMessageForRelay`; sebutan ikut terkonversi lalu terrekonstiliasi; dua vektor katalog; `ButtonV2Builder` tetap membangun bentuk warisan; hook: `FIX303-EXT item 24 (send hook): legacy buttons convert to the native interactive card on send` (frame ter-parse `interactive`, bukan `buttons`; record tersimpan tetap bentuk asal; opt-out mempertahankan `buttons`).
- **Entri katalog (§4.5):** rekonsiliasi sebutan PN↔LID + vektor `mention-reconciled-pn`; konversi warisan→native-flow + vektor `legacy-buttons-native`, `legacy-list-native` (hex hasil encoder asli atas bentuk hasil konversi). `message-proto.ts` tidak diubah: encoder sudah mengenal `interactive`/`buttons`/`list`; tidak ada tipe proto baru yang dikarang.

## 7. Berkas yang diubah

Sumber (17 berkas):
- `src/services/messages.ts` (2954 → 3304 baris)
- `src/signal/engine-provider.ts`
- `src/client/client.ts`
- `src/client/wa-version.ts`
- `src/kernel/transport/ws-transport.ts`
- `src/kernel/session/noise.ts`
- `src/services/media.ts`
- `src/services/contacts.ts`
- `src/services/view-once-download.ts` (koordinator — teruskan hash HB-724)
- `src/store/auth-state.ts`
- `src/services/newsletter.ts`
- `src/services/media-inspect.ts`
- `src/services/message-proto.ts`
- `src/services/content.ts`
- `src/services/native-flow.ts`
- `src/services/message-builder.ts`
- `spec/content-catalog.md`

Tes baru (9 berkas, 92 tes):
- `test/fix303ext-messages.test.mjs` — 10
- `test/fix303ext-signal.test.mjs` — 3
- `test/fix303ext-messages2.test.mjs` — 10
- `test/fix303ext-client.test.mjs` — 6
- `test/fix303ext-transport.test.mjs` — 8
- `test/fix303ext-media.test.mjs` — 14
- `test/fix303ext-store.test.mjs` — 5
- `test/fix303ext-features.test.mjs` — 16
- `test/fix303ext-chatbridge.test.mjs` — 20

Tidak disentuh: `~/workspace/aunucore-v3-publish/`, npm, GitHub, docs, pohon 2.x, ledger/state heartbeat. HB-672 faset `<message>` dan HB-718 (2.x) tetap di luar scope sesuai perintah.

## 8. Verifikasi akhir

- `npm test` (build dual ESM+CJS + `node --test test/` + `test:types`): **1325/1325 PASS, 0 fail, EXIT 0** (log `/tmp/fix303ext-suite-final.log`). Baseline FIX303 1233 → +92 tes, semuanya di file `test/fix303ext-*.test.mjs`.
- `tsc -p tsconfig.esm.json --noEmit`: bersih.
- HB-726 diverifikasi gagal tanpa fix (revert sementara baris dispose di `doConnect` → tes gagal connectCount 3; dipulihkan → lulus).
- Worker messages memverifikasi 8/10 tes regresi barunya GAGAL terhadap `dist/` lama (pra-perbaikan), 2 kontrol lolos; suite terkait 114/114 lolos terhadap build perbaikan.
- Worker transport memverifikasi 8/8 tes barunya terhadap build scratch `/tmp` (scratch dihapus).
- Worker chatbridge memverifikasi 1317/1317 (20 tes baru + seluruh suite) terhadap build scratch `/tmp` (scratch dihapus; satu kegagalan awal `consumer-esm` terbukti murni resolusi nama-paket dari `/tmp`, bukan berkasnya).

## 9. Hutang yang dicatat (bukan disembunyikan)

1. **F1 (scan) byte PARTIAL** — nomor field byte keempat envelope tidak tercatat di sumber mana pun; unwrap + klasifikasi tingkat record selesai, decode/encode byte menunggu nomor field tercatat (preseden D-1506-A).
2. **D-0671-D1 PARTIAL** — query id khusus `fetchInsights`/`fetchPendingInvites` tidak tercatat di ledger/spec mana pun; dipakai query id metadata dengan penyimpangan terdokumentasi eksplisit di kode + katalog; ganti satu konstanta bila id asli tercatat.
3. **F2 (scan) pemetaan inspect** — belum ada bentuk pesan `MessageHistoryBundle` di parser pohon; bila parser nanti menghasilkan node bundle, tambahkan entri ke `MEDIA_KEYS` di `media-inspect.ts` yang memetakan ke `'group-history'`.
4. **F2 (chatbridge) template** — tidak ada bentuk masukan template di `ContentInput` v3; konversi template/reminder/gallery menunggu bentuk masukan itu ditambahkan.
5. **O-1692-A / O-1692-B** (observasi run-1692, bukan scope batch): tanpa API logout di client; temp SingleFile yatim tidak disapu `clearAll()`/`dispose()` — tetap antre sebagai observasi.
6. **`DEFAULT_PARTIAL_FRAME_TIMEOUT_MS`/`FrameReassemblerOptions`** belum di-re-export di `src/kernel/session/index.ts` (di luar file tugas worker transport); tes tidak bergantung padanya.
7. **HB-614 add.3 burst** — receipt burst membaca count yang belum di-rollback (perilaku yang sama di cabang grup); receipt berurutan terverifikasi benar.
8. **Urutan terima lintas batas restart** — stanza parkir yang di-re-queue mendarat di belakang stanza yang tiba selama jendela dispose; serialisasi pulih, urutan kedatangan ketat lintas batas tidak dipulihkan (HB-698 add.4).
