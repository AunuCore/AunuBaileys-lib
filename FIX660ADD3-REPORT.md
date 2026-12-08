# Laporan perbaikan HB-660 addendum 3 — AunuBaileys v3 (`@aunucore/baileys`)

- **Perintah:** parent (sesi utama), 1 Desember 2026 ~21:15 WIB — item 31 yang
  dilipat ke 3.0.3 per aturan berdiri Aunu (temuan baru selama 3.0.3 belum
  rilis masuk 3.0.3). Batch FIX303-EXT (29 item) + add.2 (item 30) sudah
  selesai + parent-verified dan tarball 3.0.3 sudah di-stage di npm; item
  ini dikerjakan sesudahnya, untuk di-pack ulang + di-stage ulang oleh parent.
- **Pohon sumber:** `~/workspace/aunucore-v3` (v3 tree). Tidak disentuh:
  publish copy, npm, GitHub, docs, pohon 2.x, ledger/state heartbeat.
- **Hasil:** **FIXED. Suite akhir: `npm test` 1334/1334 PASS, 0 fail,
  EXIT 0** (log `/tmp/fix660add3-suite.log`; 1329 baseline pasca-add.2 +
  4 tes regresi baru + 1 tes dari worker paralel item 32–35 yang mendarat
  di pohon selama pengerjaan ini — bukan bagian item ini).
- **Faset B (encrypt/bundle) TIDAK disentuh** — sudah digugurkan parent
  sebagai duplikat HB-660 induk; bukan bagian item ini.

## 1. Temuan (HB-660 addendum 3, LOW, observasi O-660ADD2-A)

Session-record write yang gagal DI DALAM panggilan engine atomik
`decryptPreKeyWhisperMessage` dilaporkan sebagai `signal/decrypt-failed`.

- Situs: `src/signal/engine-provider.ts` cabang pkmsg
  `decryptFromPeerLocked` — `cipher.decryptPreKeyWhisperMessage(...)`
  satu panggilan engine atomik. Di dalam engine
  (`node_modules/libsignal/src/session_cipher.js:189-215`):
  `initIncoming` → `doDecryptWhisperMessage` → `storeRecord` →
  `removePreKey(preKeyId)` → return plaintext; `storeRecord`
  (`:56-59`) memanggil `storage.storeSession`, dan throw-nya merambat
  keluar lalu provider membungkusnya `signal/decrypt-failed` (catch
  `decryptFromPeerLocked`). Beda dari add.2: di sini SESI TIDAK
  tersimpan dan pre-key UTUH, jadi redelivery membangun ulang dari
  pre-key dan PULIH (bukan kehilangan permanen). Yang salah:
  pelaporan — store flake terhitung sebagai decrypt failure dan bisa
  memicu eskalasi/reset sesi sehat.
- Fakta engine yang diverifikasi firsthand: `initIncoming`
  (`session_builder.js`) TIDAK memanggil storeSession — satu-satunya
  tulis sesi dalam panggilan atomik itu adalah `storeRecord` `:208`,
  tepat sebelum `removePreKey` `:210`. Jadi satu dekripsi pkmsg =
  tepat satu panggilan storeSession.

## 2. Keputusan desain — kopling store-gagal dengan removePreKey

Ini keputusan yang wajib dicatat eksplisit, karena arah yang
disarankan brief ("tangkap storeRecord, kembalikan plaintext, retry")
saja TIDAK CUKUP dan akan menciptakan regresi:

- Menelan kegagalan storeSession begitu saja membiarkan engine
  melanjutkan ke `removePreKey` — menghapus satu-satunya jalan pulang
  sementara sesi belum tersimpan. Redelivery sesudahnya tidak bisa
  membangun ulang (tidak ada sesi, tidak ada pre-key): kehilangan
  permanen kelas add.2, diciptakan oleh perbaikan add.3 sendiri.
- Karena itu view MENANGGUHKAN penghapusan selama store gagal:
  `removePreKey` dalam operasi yang sama tidak menghapus dan tidak
  melempar — ia melaporkan penangguhan ke sink, dan provider hanya
  menjalankan penghapusan itu sesudah store pulih. Bila store tidak
  pernah pulih, kunci tetap ada dan redelivery pulih (tes ke-2).
- Bila store pulih lewat retry, sesi tersimpan dan penghapusan yang
  ditangguhkan dijalankan (tes ke-1: pre-key hilang, trafik hidup).
- Kegagalan dekripsi pkmsg yang asli TIDAK TERSENTUH: ia terjadi di
  `doDecryptWhisperMessage`, SEBELUM `storeRecord` dipanggil, jadi
  tidak ada capture yang terpicu dan jalurnya tetap
  `signal/decrypt-failed` (tes kontrol ke-3: 0 store-failed, 0
  percobaan tulis sesi).

## 3. Perbaikan

### Pendekatan yang dipilih: capture view per-operasi (pola add.2)

`DeviceHintStorageView` (sudah dibuat FRESH per cipher, pola HB-719)
mendapat dua sink tambahan di samping `onRemovePreKeyFailed` (add.2);
ketiganya hanya didaftarkan untuk dekripsi pkmsg — encrypt dan
dekripsi msg memakai cipher polos, perilaku keduanya byte-identik.

### Perubahan (`src/signal/engine-provider.ts` saja)

- `DeviceHintStorageView.storeSession` — async dengan capture: bila
  sink `onStoreSessionFailed` terdaftar dan tulis gagal, laporkan
  `(id, payload, err)` — payload = byte persis yang coba disimpan
  engine (`JSON.stringify(session.serialize())`, dihitung hanya saat
  gagal) — lalu kembalikan sukses agar engine melanjutkan dan
  mengembalikan plaintext. Tanpa sink, throw persis seperti
  sebelumnya. Bila `serialize()` sendiri gagal, tidak ada payload
  retry yang setia — kegagalan asli diteruskan (bukan di-capture).
- `DeviceHintStorageView.removePreKey` — bila `storeSessionFailed`
  sudah diset dalam operasi ini, penghapusan DITANGGUHKAN: laporkan id
  ke sink `onPreKeyRemovalDeferred` (bila terdaftar) dan kembalikan
  sukses TANPA menghapus. Tanpa sink pun penghapusan tetap dilewati —
  menghapus saat store gagal tidak pernah aman. Bila store tidak
  gagal, logika add.2 lama berlaku tanpa perubahan.
- `retryStoreWrite` — kini mengembalikan `Promise<boolean>` (true =
  tulis akhirnya mendarat, false = masih gagal + sudah disurface).
  Ketiga pemanggil lama mengabaikan nilai balik; perilaku mereka
  tidak berubah.
- `storageForDevice` / `cipherFor` — opsi kini satu objek sinks
  `{ onRemovePreKeyFailed, onStoreSessionFailed,
  onPreKeyRemovalDeferred }`, diteruskan ke view.
- `decryptFromPeerLocked` cabang pkmsg — cipher dibuat dengan ketiga
  sink; sesudah try/catch (plaintext dimenangkan): drain
  `failedStoreSessions` dulu via `retryStoreWrite(() =>
  this.store.saveSession(id, payload), …)`; bila SEMUA store pulih,
  drain `deferredPreKeyRemovals` via `retryStoreWrite` (firstError
  sintetis yang menjelaskan penangguhan); bila ada store yang tidak
  pulih, penghapusan yang ditangguhkan TIDAK dijalankan — kunci tetap
  ada untuk redelivery. Loop `failedPreKeyRemovals` (add.2) tidak
  berubah dan tetap berjalan sesudahnya.

### Yang sengaja TIDAK diubah

- Jalur encrypt/bundle (faset B), jalur msg/grup add.1, pin-commit
  HB-660 induk, perbaikan add.2 (capture removePreKey): tidak disentuh.
- Kegagalan BACA store (`loadSession` di dalam engine) tetap
  `signal/decrypt-failed` seperti sebelumnya — di luar scope (item ini
  soal kegagalan TULIS).

## 4. Tes regresi (`test/fix660add3-signal.test.mjs`, 4 tes)

Pola harness sama dengan add.2 (`FlakySessionStore` —
`saveSession` yang gagal sekali/selamanya + penghitung panggilan;
flag di-arm SESUDAH pairing, karena `processPeerBundle` sendiri
menyimpan sesi).

1. **HB-660 add.3: store gagal 1× → plaintext kembali + sembuh
   lewat retry.** `store-failed` 0×, delta `saveSessionCalls` = 2
   (satu gagal di dalam engine + satu retry provider), pre-key hilang
   sesudah retry (penghapusan yang ditangguhkan dijalankan), trafik
   maju dua arah hidup.
2. **HB-660 add.3: store gagal permanen → plaintext tetap kembali +
   `signal/store-failed` tepat 1× + redelivery pulih.** Delta
   `saveSessionCalls` = 2, pre-key UTUH, redelivery byte-identik
   BERHASIL (sesi dibangun ulang dari pre-key), `store-failed` ke-2
   tersurface tepat 1× lagi, pre-key tetap utuh.
3. **Kontrol: kegagalan dekripsi pkmsg yang asli tetap
   `signal/decrypt-failed`, 0 store-failed**, delta
   `saveSessionCalls` = 0 (dekripsi gagal sebelum langkah store),
   pre-key utuh, pesan asli tetap bisa didekripsi sesudahnya.
4. **Paritas replay:** replay sesudah dekripsi sehat vs replay
   sesudah dekripsi dengan store-gagal-transien — kode + pesan error
   IDENTIK. Keadaan pasca-perbaikan (store sembuh lewat retry)
   tidak bisa dibedakan dari jalur sehat.

Catatan "0 decrypt-failure count": pada lapisan provider, buktinya
adalah dekripsi RESOLVE (plaintext kembali) — tidak ada
`signal/decrypt-failed` yang dilempar untuk dihitung pemanggil.
`signal/store-failed` sendiri sudah masuk
`PRE_DECRYPT_VALIDATION_CODES` sejak add.1, jadi lapisan messages
juga tidak menghitungnya.

## 5. Verifikasi

- **Gagal-tanpa-fix DIBUKTIKAN:** tes ditulis dulu, build atas pohon
  pra-perbaikan, `node --test test/fix660add3-signal.test.mjs` → tes 1,
  2, 4 GAGAL dengan `signal/decrypt-failed: failed to decrypt message
  from peer: host store saveSession failed (scripted, once)` (kontrol
  tes 3 lolos). Sesudah perbaikan: 4/4 lolos.
- Satu koreksi tes oleh worker: flag `failSaveSessionAlways` di tes 2
  awalnya di-arm SEBELUM pairing — `processPeerBundle` sendiri
  menyimpan sesi, jadi setup gagal dengan
  `signal/session-init-failed`. Flag dipindah ke sesudah pairing
  (seperti tes 1); perilaku sumber sudah benar, yang salah tesnya.
- `npm run build`: 0 error pada run akhir (satu run build di tengah
  pengerjaan sempat gagal — BUKAN oleh item ini: worker paralel item
  32–35 sedang mengedit `src/services/groups.ts` dan konstanta
  `MAX_EPHEMERAL_DURATION_SECONDS` belum terdefinisi saat itu; sudah
  lengkap saat run akhir).
- `npm test` akhir: **1334/1334 PASS, 0 fail, EXIT 0** (log
  `/tmp/fix660add3-suite.log`; 1329 baseline + 4 tes baru + 1 tes
  worker paralel yang mendarat selama pengerjaan).

## 6. Observasi untuk parent (bukan scope item ini)

- **Docs 3.0.3 sudah deploy saat pengerjaan ini** (catatan MEMORY.md:
  gh-pages `b3031d01`, changelog 3.0.3 mengutip "1329 tests" — jumlah
  saat deploy). Suite akhir kini 1334 (1329 + 4 add.3 + 1 worker
  paralel); bila parent mau angkanya konsisten, changelog perlu
  refresh di re-stage/re-deploy — keputusan parent, bukan bagian
  item ini.
- **Race build dengan worker paralel item 32–35:** `npm run build`
  di tengah pengerjaan sempat gagal karena `groups.ts` worker lain
  belum lengkap; run akhir bersih. Bila parent me-repack, pastikan
  tidak ada worker lain yang sedang mengedit pohon saat build copy.
