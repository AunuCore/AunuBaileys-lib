# Laporan perbaikan HB-660 addendum 2 — AunuBaileys v3 (`@aunucore/baileys`)

- **Perintah:** parent (sesi utama), 1 Desember 2026 ~21:05 WIB — item 30 yang
  dilipat ke 3.0.3 per aturan berdiri Aunu (temuan baru selama 3.0.3 belum
  rilis masuk 3.0.3). Batch FIX303-EXT (29 item) sudah selesai +
  parent-verified dan tarball 3.0.3 sudah di-stage di npm; item ini
  dikerjakan sesudahnya, untuk di-pack ulang + di-stage ulang oleh parent.
- **Pohon sumber:** `~/workspace/aunucore-v3` (v3 tree). Tidak disentuh:
  publish copy, npm, GitHub, docs, pohon 2.x, ledger/state heartbeat.
- **Hasil:** **FIXED. Suite akhir: `npm test` 1325 → 1329/1329 PASS, 0 fail,
  EXIT 0** (baseline FIX303-EXT 1325 + 4 tes regresi baru).
- **Faset B (subagent run-1696) TIDAK disentuh** — sudah digugurkan parent
  sebagai duplikat HB-660 induk; bukan bagian item ini.

## 1. Temuan (HB-660 addendum 2, LOW, PROVEN parent via probe)

Gagal-hapus one-time pre-key SESUDAH dekripsi pkmsg sukses membuang
plaintext sebagai `signal/decrypt-failed`, dan redelivery byte-identik
gagal PERMANEN sampai `resetPeer`.

- Situs: `src/signal/engine-provider.ts` cabang pkmsg
  `decryptFromPeerLocked` — `cipher.decryptPreKeyWhisperMessage(...)`
  satu panggilan engine atomik. Di dalam engine
  (`node_modules/libsignal/src/session_cipher.js:189-215`):
  `initIncoming` → `doDecryptWhisperMessage` → `storeRecord` →
  `removePreKey(preKeyId)` → return plaintext; tanpa try/catch di sekitar
  `removePreKey`, jadi throw store host merambat keluar dan provider
  membungkusnya `signal/decrypt-failed`. Sesi SUDAH tersimpan dengan
  message key counter-0 terpakai; redelivery menemui `initIncoming`
  early-return (`session_builder.js:62-65`) lalu `doDecryptWhisperMessage`
  melempar `MessageCounterError` ("Key used already or never filled").
- Bukan duplikat: HB-660 induk = commit pin TOFU gagal (FIXED);
  HB-660 add.1 = gagal-tulis `storeRecord`/`saveSession`/`saveSenderKeyState`
  pasca-dekripsi — situs itu TIDAK PERNAH tersimpan sehingga redelivery
  pulih; di sini tulis sesi SUDAH berhasil dan yang gagal adalah hapus
  pre-key sesudahnya — konsekuensi berlawanan (permanen).

## 2. Keputusan desain — mengapa redelivery TIDAK dibuat berhasil

Ini keputusan yang wajib dicatat eksplisit, karena brief meminta pola
probe A1/A2/A3 ("redelivery byte sama tidak gagal permanen"):

- Setelah dekripsi pertama berhasil, sesi HARUS tetap tersimpan agar pesan
  ratchet berikutnya dari peer bisa didekripsi. Mengembalikan record ke
  snapshot pra-dekripsi (rollback) akan membuat pesan berikutnya gagal
  didekripsi dan sesi wedged sampai ada pkmsg baru — yang peer tidak
  punya alasan untuk mengirim, karena dari sisinya sesi sudah terbentuk.
- Message key counter-0 yang sudah terpakai tidak bisa diturunkan ulang:
  chain sudah maju. Jadi replay pkmsg yang sama TIDAK BISA berhasil
  tanpa merusak jalur maju — itu penolakan duplikat yang normal menurut
  protokol, sama seperti replay sesudah dekripsi pkmsg yang sehat.
- Yang diperbaiki adalah AKAR kerugiannya: dekripsi pertama TIDAK LAGI
  dilaporkan gagal, plaintext dikembalikan dan di-commit upstream,
  sehingga receipt terkirim dan pengirim TIDAK PERNAH me-redelivery.
  Kegagalan "permanen" hilang sebagai KEHILANGAN pesan; yang tersisa
  hanyalah penolakan replay yang identik dengan jalur sehat — dan itu
  yang dipatok tes paritas (§4, tes ke-4).

## 3. Perbaikan

### Pendekatan yang dipilih: capture view per-operasi (bukan drive internal engine)

Tiga pendekatan dipertimbangkan:

1. **Drive internal engine** (cermin pola HB-720 pada jalur msg:
   `initIncoming` + `doDecryptWhisperMessage` langsung) — DITOLAK:
   butuh decode `PreKeyWhisperMessage`, dan protobuf engine TIDAK
   diekspor dari root paket `libsignal` (`index.js` hanya mengekspor
   crypto/curve/keyhelper/ProtocolAddress/SessionBuilder/SessionCipher/
   SessionRecord). Mengimpor `libsignal/src/protobufs` (jalur internal
   dependensi) akan melewati `engine-api.ts` sebagai satu-satunya batas
   muat — rapuh terhadap bump versi engine.
2. **Mode capture pada adapter bersama** (flag/refcount) — DITOLAK:
   melawan arah HB-719 (state mutable bersama di adapter); race antar
   peer meski refcount aman, kopling tersembunyi.
3. **Capture view per-operasi (DIPILIH):** `DeviceHintStorageView`
   (sudah dibuat FRESH per cipher oleh `storageForDevice`, pola HB-719)
   mendapat parameter opsional ketiga `onRemovePreKeyFailed`. Cabang
   pkmsg membuat cipher-nya dengan sink itu; encrypt dan dekripsi msg
   memakai cipher polos — perilaku keduanya byte-identik. `removePreKey`
   adalah satu-satunya pemanggil engine atas method itu (grep
   `node_modules/libsignal/src`: hanya `session_cipher.js:210`), jadi
   sink hanya bisa terpicu dari dekripsi pkmsg.

### Perubahan (`src/signal/engine-provider.ts`)

- `DeviceHintStorageView.removePreKey` — bila sink terdaftar dan hapus
  gagal: laporkan `(id, err)` ke sink, kembalikan sukses (engine lalu
  mengembalikan plaintext); tanpa sink, throw persis seperti sebelumnya.
  Sink yang throw diabaikan (preseden `onStoreFailure`: callback host
  tidak boleh merampas plaintext yang sudah dimenangkan).
- `storageForDevice(deviceId, onRemovePreKeyFailed?)` dan
  `cipherFor(peerId, { onRemovePreKeyFailed }?)` — meneruskan opsi;
  semua pemanggil lama tanpa opsi tidak berubah.
- `decryptFromPeerLocked` cabang pkmsg — cipher dibuat dengan sink yang
  mengumpulkan ke `failedPreKeyRemovals` (hanya untuk `kind === 'pkmsg'`,
  bukan untuk encrypt/msg). Sesudah try/catch (plaintext dimenangkan),
  tiap entri di-drain via `retryStoreWrite(() => this.store.removePreKey(id), …)`
  (pola HB-660 add.1): retry sekali; bila masih gagal, surface
  `signal/store-failed` via `onStoreFailure` — tidak pernah sebagai
  decrypt failure, tidak pernah membuang plaintext.
- Pre-key yang tetap tidak bisa dihapus MENETAP di store: ia terpakai
  pada re-key berikutnya untuk peer itu, dan sesi di bawahnya sudah
  tersimpan dan sehat (dibuktikan tes ke-2: provider ketiga memakai
  bundle lama yang sama dan tetap membangun sesi).

### Yang sengaja TIDAK diubah

- `storeRecord` DI DALAM panggilan pkmsg atomik tetap apa adanya:
  bila ia gagal, sesi tidak tersimpan dan pre-key utuh, jadi redelivery
  membangun ulang dari pre-key dan pulih — kelas add.1, BUKAN kelas
  kehilangan permanen. Itu celah yang sama (store-failure di dalam
  pkmsg atomik dilaporkan sebagai decrypt-failed) tapi konsekuensi dan
  perbaikannya berbeda; dicatat sebagai observasi untuk parent (§6),
  bukan difile di sini.
- Jalur encrypt/bundle (faset B), jalur msg/grup add.1, pin-commit
  HB-660 induk: tidak disentuh.

## 4. Tes regresi (`test/fix660add2-signal.test.mjs`, 4 tes)

1. **HB-660 add.2: removePreKey gagal 1× → plaintext dikembalikan.**
   `removePreKeyCalls === 2` (retry di dalam decrypt), 0 store-failed
   (retry menyembuhkan), pre-key hilang sesudah retry, trafik maju
   dua arah hidup, replay pkmsg yang sama ditolak `signal/decrypt-failed`
   "Key used already" (duplikat, bukan kehilangan).
2. **HB-660 add.2: removePreKey gagal permanen → plaintext tetap kembali
   + `signal/store-failed` tepat 1×.** Pre-key menempel (tidak setengah
   terhapus), trafik maju hidup, provider ketiga memakai bundle lama
   yang sama tetap membangun sesi (store-failed ke-2 tersurface).
3. **Kontrol: kegagalan dekripsi pkmsg yang asli tetap
   `signal/decrypt-failed`, 0 store-failed**, `removePreKeyCalls === 0`,
   pre-key utuh, pesan asli tetap bisa didekripsi sesudahnya.
4. **Paritas replay:** replay sesudah dekripsi sehat vs replay sesudah
   dekripsi dengan removePreKey gagal — kode + pesan error IDENTIK.
   Keadaan pasca-perbaikan tidak bisa dibedakan dari jalur sehat.

## 5. Verifikasi

- **Gagal-tanpa-fix DIBUKTIKAN:** tes ditulis dulu, build atas pohon
  pra-perbaikan, `node --test test/fix660add2-signal.test.mjs` → tes 1,
  2, 4 GAGAL dengan `signal/decrypt-failed: host store removePreKey
  failed (scripted…)` (kontrol tes 3 lolos). Sesudah perbaikan: 4/4 lolos.
- `npm run build`: 0 error (dual ESM+CJS + type check bersih — termasuk
  `exactOptionalPropertyTypes` pada param opsional baru).
- `npm test` akhir: **1329/1329 PASS, 0 fail, EXIT 0** (log
  `/tmp/fix660add2-suite.log`; 1325 baseline + 4 tes baru).

## 6. Observasi untuk parent (bukan scope item ini)

- **O-660ADD2-A — `storeRecord` di dalam pkmsg atomik masih
  misreported:** bila `storeSession` gagal di dalam
  `decryptPreKeyWhisperMessage`, provider membungkusnya
  `signal/decrypt-failed` (kelas add.1, belum diperbaiki untuk cabang
  pkmsg — add.1 hanya menutup jalur msg + grup). Konsekuensi di sini
  RINGAN (sesi tidak tersimpan + pre-key utuh → redelivery pulih),
  tapi eskalasi decrypt-failure tetap bisa terpicu oleh store flake.
  Bila parent mau, perbaikan pola yang sama (split storeRecord keluar
  dari panggilan atomik) bisa dilipat ke item berikutnya — butuh
  keputusan parent, bukan bagian item 30.
- **O-1696-B terjawab:** tidak butuh API engine tingkat-rendah —
  capture view per-operasi cukup; tidak ada impor jalur internal
  `libsignal/src/*`, tidak ada pelebaran `engine-api.ts`.
- Satu koreksi tes oleh worker: asersi awal "encrypt kedua a-side adalah
  `msg`" salah — sesi initiator menyimpan `pendingPreKey` sampai menerima
  balasan (`session_cipher.js:252` menghapusnya saat dekripsi msg),
  jadi encrypt kedua sebelum balasan memang `pkmsg` (handshake normal).
  Tes diperbaiki: balasan b dulu, baru encrypt a-side `msg`.
