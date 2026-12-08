# FIXALL R2 — Laporan Batch Perbaikan v3 (pasca-3.0.1)

Tanggal: 29 November 2026. Perintah: Aunu, "langsung fix all" (~20:36 WIB).
Lingkup: perbaikan in-tree saja di `~/workspace/aunucore-v3` — TANPA rilis,
TANPA publish, TANPA push.

## Hasil gerbang (dijalankan koordinator, serial)

| Gerbang | Build | Suite | Tipe |
|---|---|---|---|
| Baseline (sebelum batch) | 0 error | 899/899 | bersih |
| Gate 1 (setelah Wave 1 + perubahan test legacy) | 0 error | **976/976** | bersih |
| Gate 2 (final, setelah Wave 2) | 0 error | **992/992** | bersih |

Tes baru: 93 (Wave 1: 77 — signal 10, store 15, pairing 10, services 19,
messages 14, relay 9; Wave 2: ditem 16). Tidak ada tes yang gagal di gerbang
mana pun; tidak ada kegagalan yang harus dikembalikan ke worker.

## 1. HB-608…HB-637 — 30/30 FIXED (+ 3 addendum FIXED)

| Item | Status | Inti perbaikan |
|---|---|---|
| HB-608 | FIXED | `applyMigration` memberi prefix 0x05 pada public key signed pre-key hasil migrasi yang 32 byte; record 33 byte lewat utuh. |
| HB-609 | FIXED | Receipt retry pemulihan sesi kini membawa material segar (`ownPreKeyBundle({oneTimeCount:1})` + identity + registration): `<retry>` + `<registration>` (4-byte BE) + `<keys>`; semua nilai di-guard bentuknya; kegagalan → receipt polos + event `messages.session-reset-failed`, tidak pernah throw. Docstring + `spec/send-receive-pipeline.md` §3/§7/§10 dikoreksi. |
| HB-610 | FIXED | `recentStarts` hanya dicatat bila `maxPerMinute` diset. |
| HB-611 + addendum 1 | FIXED | Satu akar: helper `hasProvisionalPairingMarkers(creds)`; `doConnect`/`isRegistered` mensyaratkan `me` tanpa marker provisional; `normalizeLoadedCreds` membuang `me` provisional bersama markernya (jalur restart). Kontrol: penyelesaian asli membersihkan semua marker; registrasi QR tidak pernah membawa marker. |
| HB-612 | FIXED | Kanonisasi identifier peer per-device (`canonicalPeerIdentifier` + `deviceHint` adapter); pin TOFU staging/commit/discard sepakat pada `name.<device>`; perilaku device-1 (HB-410/HB-550) utuh. Serialisasi hint lewat `hintChain` khusus karena rantai `serializeOp` per-peer bisa konkuren antar-peer. |
| HB-613 | FIXED | Adapter auth-state menegakkan cap store in-memory (pre-keys 10000, signed pre-keys 1000, sessions 2000, sender-key states 1000, peer identities 10000) via `list`+`delete` KV; kebijakan eviksi tertulis (invarian A). |
| HB-614 | FIXED | Cabang retry 1:1 mem-parse `<keys>`/`<registration>` (guard bentuk) → `processPeerBundle` sebelum resend. Tanpa sesi + tanpa bundle yang bisa dipakai: increment cap di-rollback, entri dead-letter dibuang, event baru `messages.retry-unresolvable`, pesan tetap bisa di-resend. |
| HB-615 | FIXED | Opsi `maxQueueSize` (default 500, disanitasi; invalid → `runtime/send-queue-invalid-options`); antrean penuh menolak `runtime/send-queue-full`; `pending` tidak pernah melewati cap. |
| HB-616 + addendum 1 | FIXED | `BroadcastRelay` meneruskan `messageSecret` build validasi ke setiap pengiriman per-JID (parameter ketiga opsional pada port pengirim relay); `sendLocationButtonCard` membangun via `buildOutgoing` dan mengembalikan `cardBytes` yang byte-equal dengan yang terkirim (+ `messageSecret` pada tipe hasil). |
| HB-617 | FIXED | Lihat HB-635 (rewrite satu loop): kegagalan yang muncul sebagai penolakan `connect()` DAN event close dilipat menjadi tepat satu outcome per siklus. |
| HB-618 | FIXED | Sama dengan HB-612 (satu perbaikan): device 1 dan 2 dari peer yang sama ter-pin independen, tidak saling mengunci. |
| HB-619 | FIXED (deviasi tercatat, §4.1) | Guard menolak re-mint id pre-key yang sudah diterbitkan dan masih tersimpan, dengan `signal/invalid-argument`. |
| HB-620 + HB-624 | FIXED | Satu definisi "current" signed pre-key di kedua store: **keyId tertinggi**. `InMemorySignalStore.loadSignedPreKey()` memindai max keyId; komentar kontrak `SignalStore` ditulis ulang dengan definisi + alasannya. |
| HB-621 + HB-627 | FIXED | Dedup-sebelum-dekripsi untuk id yang sudah ter-commit (mesin `dedupKeysFor` yang ada, semua bentuk alamat tertaut) lintas pkmsg/msg/group: redelivery mengirim ulang delivery receipt lalu kembali — tanpa dekripsi, tanpa penghitungan kegagalan, tanpa reset. Urutan cabang HB-580 utuh. |
| HB-622 | FIXED | Kedua tag membership-request grup masuk cabang join-request yang ada di parser notifikasi. |
| HB-623 | FIXED | Receipt `mediaretry` memancarkan event terdeklarasi `messages.media-update`; tidak ada API re-upload yang dibangun. |
| HB-625 | FIXED | Validasi bentuk pada jalur simpan kedua store sebelum deref apa pun; semua field material kunci wajib `Uint8Array`. Keputusan: material kunci berbentuk string DITOLAK, bukan di-decode (konsisten dengan `saveIdentity`). Error terstruktur: `auth-state/invalid-record` (adapter) / `signal/invalid-record` (memory store). |
| HB-626 | FIXED | `SingleFileKeyValueStore` persist-then-commit: snapshot diambil di dalam antrean terserialisasi, persist dulu, cache ditukar hanya setelah persist sukses; persist gagal → cache + disk tetap di state lama (set dan delete). |
| HB-628 | FIXED | Flag `requestInFlight` pada `requestPairingCode` (diset sinkron, dibersihkan di `finally`); panggilan konkuren kedua menolak `session/pairing-in-progress` (`context.reason === 'in-flight'`). |
| HB-629 | FIXED | Getter `transitions` mengembalikan salinan defensif (array + per-entri). |
| HB-630 | FIXED | Counter kegagalan dekripsi dikunci per (chat, pengirim kanonis); reset-on-success hanya menghapus kunci itu. |
| HB-631 | FIXED | `computePatch` appstate mengembalikan `base`; commit hanya bila `this.states.get(collection) === base`, memutasi base in-place. (Deviasi: resync tidak dirutekan lewat applyQueue — alasan tercatat di laporan worker W5.) |
| HB-632 | FIXED | Envelope view-once hanya ditandai untuk `'v1'|'v2'|'v2ext'`; `mediaOf` meng-guard record; slot malformed → `runtime/not-view-once`. |
| HB-633 | FIXED | `hasKey` hanya true untuk `Uint8Array` non-kosong; kunci string → `missing-media-key`. |
| HB-634 | FIXED | `send()` menyalin opts, mem-pin messageId, dan mem-pin satu messageSecret acak 32 byte untuk kind bisnis / `secureMetaServiceLabel` bila pemanggil tidak menyediakannya. |
| HB-635 | FIXED | `ReconnectManager` ditulis ulang sebagai SATU loop iteratif (`runLoop`): tanpa rekursi, tanpa rantai paralel, tanpa frame/socket tertahan; semantik §§ D phase2-runtime dipertahankan (double-start ditolak, dispose membatalkan retry tertunda, maxAttempts giveUp, jadwal `backoffDelay`). |
| HB-636 | FIXED (kedua separuh; deviasi bentuk gate, §4.2) | Provider: `SessionRecord.deserialize` dibungkus → `signal/corrupt-session`. Migrasi: gate `convertSessionFile` menolak record non-objek dan `_sessions` yang bukan plain object, dengan entri `rejected` per-file. |
| HB-637 | FIXED | Parser notifikasi grup: cabang `modify` → `group-participants.update` action `'modify'`; cabang `create` → `groups.upsert` + `chats.upsert` via `parseGroupNode`. |
| HB-577 addendum | FIXED | (a) Bootstrap diserialkan lintas retry timeout: memo memegang attempt mentah, timeout hanya membatasi tunggu pemanggil; attempt yang timeout di-join, tidak di-race; memo dibersihkan hanya saat attempt sendiri reject (tanpa promise yatim). (b) `ownPreKeyBundleLocked` memverifikasi signature signed pre-key tersimpan terhadap identity tersimpan sebelum publish; mismatch → `signal/corrupt-signed-pre-key`. |

Di luar lingkup dan TIDAK disentuh, sesuai brief: HB-604 (keputusan owner),
O-1511-A, O-1437-A (HELD), child `<invite>` gp2 (observasi saja), pohon 2.x.

## 2. Putusan O-

- **O-1490-A — RESOLVED dengan fix.** Lubang sebenarnya: id hasil migrasi yang
  ter-konsumsi (terhapus) sebelum mint pertama provider tidak terlihat oleh
  kedua derivasi high-water, sehingga provider baru bisa me-re-mint id itu
  dengan material berbeda. Fix di batas migrasi: `applyMigration` men-seed
  slot high-water store ke id pre-key migrasi maksimum bila store mengekspos
  `savePreKeyHighWater` (slot monoton — tidak pernah mundur). Terbukti
  end-to-end oleh tes: seed == 2 pasca-migrasi, bundle mint [3,4], kunci
  migrasi dihapus + provider baru → mint berikutnya 5, id 1 tidak pernah
  tercipta ulang.
- **O-1504-A — TUNTAS di level adapter; class KV TIDAK boleh di-bound.**
  `MemoryAuthKeyValueStore` adalah backend polos di bawah adapter dan juga
  menampung namespace singleton (creds, jendela pairing, identity,
  registration id, high-water mark) — bound di layer itu tidak bisa
  membedakan kunci singleton dari kunci koleksi dan bisa menghapus
  kredensial. Audit konsumen in-tree: satu-satunya jalur pertumbuhan
  berbentuk koleksi adalah koleksi signal adapter, yang kini ter-cap oleh
  fix HB-613. Tidak ditemukan konsumen tak-terbatas lain atas KV mentah.

## 3. D-items

| Item | Status | Catatan |
|---|---|---|
| D-1501-A `sendForwardChannel` | **PARTIAL** | Permukaan objek lengkap: `ForwardedNewsletterInfo`, `normalizeForwardedNewsletterInfo` (validasi JID channel + nama, default tercatat serverMessageId 1 / forwardingScore 1), `buildForwardChannelContent`, `NewsletterService.sendForwardChannel` via port kirim terinjeksi (tanpa port → `service/send-forward-no-transport`). Faset byte-encoding menolak dengan error bernama `content/forwarded-newsletter-wire-unrecorded` — nomor field ContextInfo untuk info newsletter-terusan tidak tercatat di sumber mana pun; menolak dengan nama dipilih daripada membuang diam-diam atau mengarang nomor. |
| D-1504-A `newsletterJidFromInvite` | FIXED | `extractNewsletterInviteCode` + resolve Mex `xwa2_newsletter_metadata` `{key, type:'INVITE'}` → `parseNewsletterMetadata(raw).id`. Deviasi tercatat: tidak ada query id khusus-invite yang tercatat, jadi dipakai query id metadata newsletter yang sudah tercatat di pohon (`6563316087068696`). |
| D-1505-A | FIXED | Event `messages.view-once-unavailable` terdeklarasi di `MessagesEventMap` (pola lokal service pemilik jalur terima, sama seperti `messages.retry-unresolvable` Wave 1), payload di-guard bentuk dari attrs notifikasi; subscribe di `start()`, unsubscribe di `dispose()`. Opsi `viewOnceResend` default OFF (off = event saja, nol stanza); on = satu retry-receipt (bentuk resend-request yang sudah tercatat di pohon; derivasi ditandai di spec). |
| D-1506-A spoiler `contextInfo.isSpoiler` | **PARTIAL** | Dari fakta protokol tercatat SAJA (donor TRAP — tidak ada kode donor yang di-port). `MediaInput.spoiler` (non-boolean ditolak `content/invalid-spoiler`), `withMediaSpoiler`/`mediaSpoilerOf` (kind media saja), sisi terima: hasil `inspectMediaDownload` membawa `spoiler: boolean`. Byte-encoding menolak dengan nama `content/spoiler-wire-unrecorded` — nomor field `isSpoiler` tidak tercatat. |
| D-1506-B | FIXED | `getMediaType` baru diekspor di media-inspect (di situlah klasifikasi hidup di v3); `instantImageMessage` → `image`, `instantVideoMessage` → `gif` iff `gifPlayback === true` selain itu `video`. Level kunci-objek saja — tidak ada nomor field yang diklaim. Untuk `instantVideoMessage` dua sumber ledger bahkan berbeda pendapat soal nomor (136) — alasan tambahan untuk tidak menyentuh angka. |
| D-1475-A | **PARTIAL (tetap, terverifikasi ulang)** | Pencarian ulang menyeluruh (tree `src/`+`spec/`, ledger penuh, recon-1475, laporan batch sebelumnya): nomor field add-on pesan-terenkripsi-rahasia tidak tercatat di mana pun. Catatan utang yang ada di `processEncryptedEdit` sudah presisi — dibiarkan utuh; putusan re-check dicatat sebagai entri katalog baru. Tidak ada byte wire yang dikarang. |
| D-1481-H history-sync on-demand | **DEFERRED** | Lihat §5 — nama tercatat, angka tidak. |

## 4. Deviasi dari brief/ledger (semua disengaja, dengan alasan)

1. **HB-619** — Guard literal `startId <= oneTimePreKeyHighWater` tidak bisa
   diterapkan tanpa mematahkan baseline ter-pin: bootstrap sendiri mint
   id 1..30 lewat jalur mentah, ~8 file tes secara sah me-re-mint id
   bootstrap yang belum diterbitkan, dan tes HB-570 me-re-mint id SETELAH
   ter-konsumsi. Implementasi melacak `publishedPreKeyHighWater` terpisah
   (hanya mint lewat jalur penerbitan) dan menolak hanya bila rentang yang
   diminta tumpang tindih id terbit yang masih tersimpan; id ter-konsumsi
   boleh di-mint ulang. Model bahaya ledger terpenuhi persis.
2. **HB-636 (gate migrasi)** — Brief memerintahkan menolak `_sessions` yang
   "bukan array"; itu terbalik secara faktual untuk engine ini: `_sessions`
   pada record sesi terserialisasi adalah DICTIONARY plain object
   (`Object.entries(data._sessions)`; bentuk probe run-1515 sendiri
   `{dead:{}}`). Gate literal-array menolak SETIAP record sesi asli —
   terbukti mematahkan tes round-trip HB-560. Gate diimplementasikan sebagai
   "ada tapi bukan plain object": tetap menolak contoh regresi brief
   (`_sessions: "nope"`) dan semua bentuk non-dictionary, record asli lewat
   utuh, HB-560 hijau lagi.
3. **HB-625** — Material kunci string ditolak, bukan di-base64-decode
   (konsisten dengan `saveIdentity`).
4. **HB-614** — Regresi P1 dimodelkan dengan receipt yang membawa bundle
   (bentuk paritas): receipt polos tidak membawa material kunci, jadi tidak
   ada implementasi yang bisa membuat resend-nya pkmsg tanpanya; jalur
   receipt-polos-tanpa-sesi dicakup P2 (unresolvable). Sisa wart: event
   `messages.dead-letter` masih terpicu di dalam `sendWithRetry` sebelum
   cleanup menangkapnya; hanya daftar `deadLetters()` yang di-rollback.
   Menghapus event itu butuh perubahan internal jalur-kirim di luar lingkup
   item.
5. **HB-628** — Memakai gaya `SessionError('pairing-in-progress')` yang sudah
   ada (identik dengan guard race `completePairing` di client) daripada
   menambah subclass error baru.
6. **HB-617/635** — Determinisme baru: close logged-out yang tercatat selama
   attempt connect yang gagal kini giveUp secara deterministik (pra-fix
   hasil ini tergantung urutan antara dua rantai); close disengaja selama
   attempt gagal diperlakukan sebagai kegagalan biasa (retry), sama seperti
   rantai penolakan pra-fix.
7. **D-1501-A / D-1506-A** — PARTIAL pada byte-encoding (lihat §3): nama +
   penempatan tercatat, nomor field tidak ada di sumber mana pun. Penolakan
   bernama menggantikan silent-drop.
8. **D-1504-A** — Query id metadata yang tercatat dipakai ulang untuk varian
   invite (tidak ada id khusus-invite yang tercatat).
9. **D-1505-A** — Resend memakai bentuk retry-receipt yang sudah tercatat di
   pohon; tidak ada bentuk stanza resend khusus view-once yang tercatat.
10. **D-1481-H** — Brief memerintahkan implementasi; auditor Fase 2 membuktikan
    hanya NAMA field + NAMA member enum yang tercatat (sumber farm PyLeys,
    recon-1515, terverifikasi parent via GitHub Contents API). Nomor field
    keenam field, nilai numerik enum, dan nomor field pesan induk tidak ada
    di tree maupun di semua sumber yang dicari (`grep PeerData` di
    `src/ spec/ test/` = 0 hit; tidak ada berkas `.proto`; katalog tidak
    punya seksi PeerDataOperation). Di bawah aturan kejujuran brief sendiri
    (jangan mengarang byte wire), item ini DEFERRED — lihat §5.

## 5. Fase 2 (PARTIAL/DEFERRED batch sebelumnya) — re-check

Auditor read-only memeriksa ulang 21 item terhadap semua sumber pasca-laporan
sebelumnya (recon/ledger run-1501…1516 + seluruh tree). Catatan lengkap:
`FIXALL-R2-FASE2-NOTES.md`.

- **19 item TETAP DEFERRED penuh**: D-1481-B (stanza terjadwal/unschedule),
  D-1481-C (status/revoke), D-1481-D (10 konstruktor), D-1481-E (6 konstruktor
  stiker + allowlist default — host tidak tercatat di mana pun), D-1481-G
  (guard + wss room/seat), videoEndCard, D-1487-A (semua faset), Ban Checker
  (nama saja di daftar paritas run-1504 — tanpa endpoint/format), reaksi foto,
  field wire kuis poll, newsletterVotePoll, engine loudness, keep wire
  (terverifikasi ulang firsthand: tidak ada field keep di `SYNC_ACTION_FIELD`,
  tidak ada tipe keep di encoder), header lokasi pesan-tunggal, footerAudio +
  product-header, VoIP offer/accept/terminate + protokol relay + frame/codec,
  engine voice recognition, set/claim username, dan D-1456-A (11 primitif —
  farm-notes run-1456-nov29 hanya mencatat nama/deskripsi + field target 97 +
  mekanisme `unifiedResponse`, tanpa nomor field sub-pesan).
- **D-1481-H**: tercatat di level nama saja (lihat §4.10) — tetap DEFERRED.
- **Item 21 teridentifikasi, status tidak berubah**: factory D-1481-A tambahan
  yang tercatat adalah `useNekoDBAuth` (backend basis-data tertanam "NekoDB"),
  disebut di `heartbeat-recon/recon-1481.md:21`; fragmen auth sengaja tidak
  menuliskan nama itu (aturan clean-room). 0 hit di recon/ledger 1501–1516
  maupun di tree.
- **0 item** yang bentuk wire lengkapnya baru tercatat — tidak ada penangguhan
  yang terangkat selain yang sudah tercakup di §1/§3. Semua delta lain di
  run-1501…1516 (D-1501-A/1504-A/1505-A/1506-A/1506-B) diperiksa terhadap
  setiap faset Fase 2: tidak ada yang membuka faset mana pun.

## 6. Perubahan test legacy + spec (dengan alasan)

Perubahan test yang sudah ada — diterapkan KOORDINATOR di Gate 1 (worker
dilarang mengeditnya; mereka mendaftarkannya):

1. `test/messages.test.mjs`, tes (b) dedup — judul + asersi jumlah receipt
   1 → 2. Alasan: fix HB-621/627 memang mensyaratkan redelivery id ter-commit
   mengirim ulang delivery receipt; asersi upsert/store tidak berubah.
   (Catatan: laporan worker W3 menyebut file ini sebagai
   `test/fixpost-o1470a.test.mjs`; lokasi sebenarnya `test/messages.test.mjs`
   — substansi identik, koordinator memverifikasi langsung.)
2. `test/phase2-relay.test.mjs`, tes "O: sendLocationButtonCard sends the
   location first, then the card" — kesetaraan emas `cardBytes` diganti
   `startsWith(golden)` + `messageSecret?.length === 32`. Alasan: pasca
   HB-616 addendum 1, `cardBytes` yang dikembalikan adalah byte terkirim
   sebenarnya (bentuk emas + field messageSecret ter-stamp), jadi tidak akan
   pernah sama dengan vektor emas tanpa-secret; kesetaraan emas tetap ter-pin
   pada tes `buildLocationButtonCard` sendiri. Asersi urutan tidak berubah.
3. Barrel export: `hasProvisionalPairingMarkers` ditambahkan ke
   `src/kernel/session/index.ts` (sisa dari W4 — file itu bukan miliknya;
   client mengimpor langsung dari `pairing-code.js`, jadi tidak ada yang
   terblokir sebelumnya).

Perubahan spec:

- `spec/send-receive-pipeline.md` §3/§7/§10 — dikoreksi mengikuti perilaku
  HB-609 yang baru (docstring lama salah: mengklaim receipt polos).
- `spec/content-catalog.md` — satu seksi tambahan berisi entri + vektor emas
  untuk kelima D-item Wave 2 dan putusan re-check D-1475-A (Bahasa Indonesia,
  sumber dicantumkan), termasuk catatan deviasi D-1501-A/D-1504-A/D-1505-A/
  D-1506-A di dalam entrinya masing-masing.
- `src/signal/provider.ts` — komentar doc kontrak penolakan `generatePreKeys`
  (HB-619). `src/signal/signal-store.ts` — komentar kontrak definisi
  signed-pre-key "current" (HB-624).

File tes baru batch ini: `test/fixr2-signal.test.mjs` (10),
`test/fixr2-store.test.mjs` (15), `test/fixr2-pairing.test.mjs` (10),
`test/fixr2-services.test.mjs` (19), `test/fixr2-messages.test.mjs` (14),
`test/fixr2-relay.test.mjs` (9), `test/fixr2-ditems.test.mjs` (16).

## 7. Ringkasan hitungan

- HB-608…HB-637: **30 FIXED, 0 PARTIAL, 0 DEFERRED** (+ HB-577 addendum,
  HB-611 addendum 1, HB-616 addendum 1: FIXED).
- D-items adopsi: **3 FIXED** (D-1504-A, D-1505-A, D-1506-B), **2 PARTIAL**
  (D-1501-A, D-1506-A — permukaan objek lengkap, byte-encoding menolak dengan
  nama karena nomor field tidak tercatat).
- D-1475-A: **PARTIAL tetap** (terverifikasi ulang). D-1481-H: **DEFERRED**.
- Fase 2 lama: **19 DEFERRED tetap**, 1 teridentifikasi tanpa perubahan
  status, 0 terangkat.
- Suite: 899 → **992/992**. Build: **0 error**. Tipe: bersih.
- Tidak ada rilis/publish/push yang dilakukan — batch ini in-tree saja.
