# Laporan perbaikan item 32–35 (run-1697) — AunuBaileys v3 (`@aunucore/baileys`)

- **Perintah:** parent (sesi utama), 1 Desember 2026 ~21:26 WIB — empat item yang
  dilipat ke 3.0.3 per aturan berdiri Aunu (temuan baru selama 3.0.3 belum
  rilis masuk 3.0.3). Batch FIX303-EXT (29 item) + HB-660 add.2 (item 30)
  sudah selesai + parent-verified; tarball 3.0.3 sudah di-stage di npm.
  Item-item ini dikerjakan sesudahnya, untuk di-pack ulang + di-stage ulang
  oleh parent.
- **Pohon sumber:** `~/workspace/aunucore-v3` (v3 tree). Tidak disentuh:
  `src/signal/engine-provider.ts` (worker paralel HB-660 add.3, item 31),
  publish copy, npm, GitHub, docs, pohon 2.x, ledger/state heartbeat.
- **Hasil:** **4/4 FIXED, 0 PARTIAL, 0 GAGAL.**
- **Suite (scratch `/tmp`, lihat §6): `npm test` 1344/1344 PASS, 0 fail,
  EXIT 0** — baseline 1329 (pasca-add.2) + 4 tes worker add.3 yang mendarat
  di pohon selama worker ini berjalan + 11 tes baru item 32–35.
  Parent menjalankan suite penuh di pohon asli sesudah kedua worker selesai.

## 1. HB-727 (LOW) — `toggleEphemeral` input tak-valid diam-diam mematikan ephemeral — FIXED

- **Situs:** `src/services/groups.ts` `toggleEphemeral` (:357-362).
- **Perbaikan:** validasi batas seperti guard mute HB-707
  (`chats.ts:95-113`): `durationSeconds` harus `typeof number` +
  safe-integer + `0..7_776_000` (90 hari, durasi terpanjang yang
  ditawarkan server); selain itu tolak dengan
  `KernelError('service/invalid-request', …)` SEBELUM frame dikirim
  atau event di-emit. `0` tetap valid (mematikan ephemeral);
  `sanitizeInt` tidak lagi dipakai di sini — sarannya dulu ("sanitasi
  via sanitizeInt seperti toggleEphemeral") terbukti tidak aman untuk
  pemakaian ini karena meruntuhkan semua input tak-valid ke 0.
- **Tes (`test/fix727-729-groups.test.mjs`):** NaN, `-5`, `Infinity`,
  `'abc'`, `1.5`, `1e20`, `7_776_001` → tolak + 0 frame + 0 event;
  kontrol `0` → `[not_ephemeral]`, `86400`/`7_776_000` → expiration
  persis + event `ephemeralDuration` persis.

## 2. HB-728 (LOW) — `NewsletterVotePoll.vote` memberi receipt sukses meski port menjawab `{ acknowledged: false }` — FIXED

- **Situs:** `src/services/newsletter-vote-poll.ts` `vote` (:117-139) +
  receipt (~:141-155).
- **Perbaikan:** sesudah cek bentuk hasil port, jawaban object dengan
  `acknowledged === false` kini gagal terstruktur
  (`KernelError('runtime/newsletter-vote-not-acknowledged', …)` via
  pola `fail(...)` yang sudah ada di berkas) TANPA menerbitkan receipt.
  `acknowledged: true` dan hasil void tetap seperti sekarang (receipt).
  Field `acknowledged` yang hilang (object tanpa field) tetap
  diperlakukan seperti sebelumnya — hanya `false` eksplisit yang gagal.
- **Tes (`test/phase2-runtime.test.mjs`, blok H):** kasus `false` baru
  + kontrol void tetap me-receipt; kasus lama (`true` + port throw)
  tidak berubah.

## 3. HB-729 (LOW) — metode setting grup mengkoersi nilai bertipe-salah menjadi nilai wire yang salah — FIXED

- **Situs:** `src/services/groups.ts` `settingUpdate` (:336-353),
  `joinApprovalMode` (:365), `memberAddMode` (:375).
- **Perbaikan:** validasi tipe di batas, sebelum frame atau emit:
  `announce`/`restrict` harus `boolean` bila didefinisikan;
  `joinApprovalMode` `on` harus `boolean`;
  `memberAddMode` `mode` harus `'admin' | 'all_member'` — selain itu
  tolak dengan `KernelError('service/invalid-request', …)`. Tidak ada
  lagi perintah yang berlawanan dengan maksud pemanggil.
- **Tes (`test/fix727-729-groups.test.mjs`, per situs):**
  `settingUpdate({announce:'false'})` / `({restrict:0})` /
  `({announce:1})` / `({restrict:'yes'})`,
  `joinApprovalMode('false')`, `memberAddMode('bogus')` → tolak +
  0 frame + 0 event; kontrol: `settingUpdate({announce:true,
  restrict:false})` → node `announcement` + `unlocked`,
  `joinApprovalMode(false)` → state `off`,
  `memberAddMode('admin')` → `admin_add`.

## 4. D-1697-A (fitur) — tombol native URL + copy-code — FIXED

- **Bentuk wire (tercatat dari donor, diimplementasi dari fakta
  protokol — tidak ada kode yang di-porting, tidak ada nama pihak
  ketiga):** `cta_url` dengan
  `buttonParamsJson: JSON.stringify({display_text, url, merchant_url})`
  (`merchant_url` bawaan = `url`); `cta_copy` dengan
  `buttonParamsJson: JSON.stringify({display_text, id, copy_code})`
  (`id` bawaan = `copyCode`); keduanya melempar bila `text` hilang
  (di v3: error terstruktur, bukan Boom).
- **Perbaikan (`src/services/message-builder.ts` `ButtonBuilder`):**
  `compile()` kini meng-encode `addUrl` → `{name:'cta_url',
  paramsJson}` dan `addCopy` → `{name:'cta_copy', paramsJson}` lewat
  encoder bersama (field 1 = nama, field 2 = paramsJson —
  `message-proto.ts:2330`, generik; tidak ada perubahan encoder).
  `text` hilang sudah ditolak terstruktur di `addUrl`/`addCopy`
  sendiri (`reqLabel` → `builder-invalid-input`). Pesan yang hanya
  berisi tombol URL/salin kini bisa di-build (dulu gagal
  `builder-no-encodable-content`); pesan tanpa judul/body/tombol tetap
  gagal dengan kode yang sama. `setImage` tetap deferred (bentuk
  header media tidak tercatat). Call/location TIDAK termasuk — v3 sudah
  punya builder CTA untuk itu.
- **Katalog (`spec/content-catalog.md` entri A +
  `spec/catalog-fragments/p2-builder.md`):** klausa deferred
  `addUrl`/`addCopy` dihapus dari baris "Faset deferred"; vektor baru
  `builder-button-url-copy` ditambahkan (hex nyata dari encoder v3
  sendiri, tanpa stempel `messageSecret` — pola HB-616 add.2) dan
  dicantumkan pada baris "Status vektor". Entri C (Rich Menu)
  TIDAK diubah: faset `footer.url`-nya masih deferred — pemetaan
  footer URL ke tombol menu kaya belum tercatat; bentuk `addUrl`
  saja tidak mendefinisikannya (tindak lanjut, bukan bagian item ini).
- **Tes:** `test/fix727-729-builder.test.mjs` (2 tes: round-trip
  encode + golden vector + `deferred` kosong; `text` hilang →
  `builder-invalid-input` untuk label kosong/bukan-string dan code
  kosong) + 2 tes lama di `test/phase2-builder.test.mjs` diperbarui
  ke perilaku baru (URL/salin kini ter-encode; hanya `headerImage`
  yang deferred; URL-only kini berhasil di-build).

## 5. Berkas yang diubah

Sumber (3 berkas):
- `src/services/groups.ts` (HB-727 + HB-729)
- `src/services/newsletter-vote-poll.ts` (HB-728)
- `src/services/message-builder.ts` (D-1697-A)

Spec (2 berkas):
- `spec/content-catalog.md` (entri A: deferred + vektor)
- `spec/catalog-fragments/p2-builder.md` (entri A: deferred + vektor)

Tes (11 baru + 2 diperbarui):
- `test/fix727-729-groups.test.mjs` — 8 (baru)
- `test/fix727-729-builder.test.mjs` — 2 (baru)
- `test/phase2-runtime.test.mjs` — +1 (kasus `acknowledged: false`)
- `test/phase2-builder.test.mjs` — 2 diperbarui ke perilaku baru D-1697-A

Tidak disentuh: `src/signal/engine-provider.ts` +
`test/fix660add3-signal.test.mjs` (worker paralel add.3),
`~/workspace/aunucore-v3-publish/`, npm, GitHub, docs, pohon 2.x,
ledger/state heartbeat. Tidak ada publish.

## 6. Verifikasi

- **Gagal-tanpa-fix DIBUKTIKAN:** tes ditulis dulu; salinan scratch
  `/tmp/fix727-729-prefix` dengan ketiga berkas sumber di-revert ke
  pra-perbaikan (build 0 error) → **8 tes gagal**: HB-727 (1),
  HB-729 (3: settingUpdate, joinApprovalMode, memberAddMode),
  HB-728 (1), D-1697-A (3: round-trip + 2 tes builder lama yang
  diperbarui); semua kontrol lain di keempat berkas tes lolos.
  Tepat 8 = seluruh tes regresi baru/diubah. Sesudah perbaikan: 55/55
  lolos pada keempat berkas tes.
- **Suite penuh di scratch** (`/tmp/fix727-729-scratch`, salinan pohon
  + `node_modules` di-symlink, build + `npm test` di sana — dist
  pohon asli tidak pernah dibangun oleh worker ini):
  **1344/1344 PASS, 0 fail, EXIT 0** (build 0 error, `test:types`
  bersih). Hitungan: 1329 baseline pasca-add.2 + 4 tes add.3 yang
  mendarat di pohon selama worker ini berjalan + 11 tes baru item
  32–35. Scratch dihapus sesudahnya.
- **Catatan untuk parent:** angka suite akhir di sini (1344) sudah
  melampaui angka 1329 yang dikutip changelog docs 3.0.3 saat
  deploy (~21:31 WIB) — re-pack + re-stage + penyesuaian angka docs
  adalah langkah parent, bukan bagian item ini.

## 7. Hutang yang dicatat (bukan disembunyikan)

1. **Entri C (Rich Menu) `footer.url`** — faset masih deferred;
   bentuk `addUrl` tidak mendefinisikan pemetaan footer URL menu kaya.
2. **`RichDeferred` kind `urlButton`/`copyButton`** — tidak lagi
   diproduksi `ButtonBuilder` (kini ter-encode); anggota union
   dibiarkan utuh (tidak ada pemakai lain yang diubah).
