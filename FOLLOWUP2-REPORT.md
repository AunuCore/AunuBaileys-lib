# Laporan Sesi Follow-up 2 — aunucore-v3 (28 November 2026)

Perintah parent: dua sisa yang sudah parent-verifikasi pasca Massive
Update + satu keputusan kecil. Baseline masuk: Massive Update selesai,
suite **399/399**. Satu agen, tanpa subagen.

**Hasil akhir: `npm run build` 0 error; `npm test` 402/402 PASS
(399 + 3 tes baru) + cek resolusi tipe lulus; suite berjalan sampai
selesai. Nama paket + versi tidak diubah
(`aunucore-v3` / `0.0.0-local.0`).**

---

## 1. HB-528 ADDENDUM run-1445 — mint pre-key tanpa serialisasi (FIXED)

`ownPreKeyBundle`, `generatePreKeys`, `generateSignedPreKey` di
`src/signal/engine-provider.ts` melakukan load-modify-save atas state
store bersama tanpa `serializeOp`, padahal semua method
load-modify-save lain di kelas itu memakainya. Dua mint konkuren
membaca snapshot yang sama: signed keyId sama (2=2) dengan pubkey
berbeda, one-time id [31..35] bertabrakan 5/5, dan bundle pecundang
mati di store (peer gagal dekripsi).

**Fix:** ketiga entry point minting kini berjalan di rantai
`'prekeys'` yang sama (publik = wrapper + `serializeOp`, body di
`*Locked`). `ownPreKeyBundleLocked` memanggil `createPreKeysRaw`
langsung — bukan `generatePreKeys` publik — karena masuk ulang ke
rantai yang sama dari dalam akan deadlock. `runPreKeyPass`
sisi-klien tidak disentuh (sudah diperbaiki); faset ini
provider-level dan bertahan untuk host SignalProvider langsung.

**Tes:** `test/followup2-signal.test.mjs`, 3 tes (pola probe P1/P2/
P3). Dibuktikan GAGAL pra-fix lewat revert sementara (tabrakan
[31..35] vs [31..35], keyId 31=31), lalu fix dipulihkan byte-identik.

**Probe run-1445, dijalankan ulang terhadap build hasil fix —
FLIP:**

- P1: `id1=2 id2=3 sameId=false`, one-time [31..35] vs [36..40],
  `collidingIdsWithDifferentKeys=0/5` → `no-collision`
- P2: id [31..35] vs [36..40], `0/5` → `no-collision`
- P3 (berkas `-p3`): kontrol sekuensial DECRYPTED; `loser otk=31
  winner otk=32`; **loser DECRYPTED** (pra-fix FAILED); **winner
  DECRYPTED**; store `has31=false` sesudah percobaan pecundang
  (kunci terpakai, benar)

Catatan jujur: string verdict P3 tetap `inconclusive` — rumus
verdict probe mendeteksi pola BUG (loser FAILED + winner DECRYPTED);
pasca-fix pecundang DECRYPTED sehingga labelnya tidak berlaku,
tetapi baris hasilnya membuktikan flip. P3 di dalam berkas
`t1445-probe.mjs` (tanpa seed identitas) gagal di sisi winner karena
TOFU — cacat rig probe itu sendiri, alasan berkas `-p3` ada.

## 2. Modernisasi probe t1443 — HB-526 addendum (FLIPPED)

Parent menjalankan ulang keempat probe yang ditunda: t1440, t1442,
t1444 FLIP; t1443 tidak — tetapi fix-nya diverifikasi benar untuk
komposisi nyata. Penyebabnya: FakePort probe lama tidak punya
`sendNodeTracked`, sehingga `sendStanza` jatuh ke `sendNode` tanpa
pelacakan. Probe ditulis ulang: FakePort kini menawarkan
`sendNodeTracked` yang menolak SessionError `session/send-failed`
saat frame di-drop (cermin FakePort tes tree + error klien nyata).

**Hasil probe termodernisasi — FLIP, exit 0:**

- T0 CONTROL OK (distribusi terkirim → B mendekripsi)
- T1 FLIPPED: `send()` menolak `session/send-failed`, 9 percobaan
  terlacak gagal (3 distribusi × 3 percobaan kirim), dead-letter=1,
  0 stanza grup — kehilangan itu keras, bukan diam-diam
- T2 FLIPPED: kirim kedua memasok ulang distribusi, B mendekripsi
  pesan grup

**Tes regresi di tree sudah ada** — tidak ditambah duplikat:
`test/massive-hb533-addendum.test.mjs:451` ("a dropped distribution
fails loudly and is re-supplied on the next send"). Semantik
fallback tanpa-pelacakan tidak diubah (degradasi terdokumentasi
untuk transport tanpa `sendTracked`).

## 3. K-A — keputusan pengkabelan hook eviksi (host-only)

`InMemorySignalStoreOptions.onEvict` + `evictionCounts()` ada, tetapi
tidak ada pemanggil in-tree yang memasang hook. **Keputusan:
pengkabelan host-only adalah panggilan yang benar; tidak ada default
sink yang dipasang di klien.** Alasan: hook dirancang sebagai seam
host (host yang membangun store-nya sendiri memasang `onEvict`,
misalnya ke BlackBox miliknya); klien tidak punya sink diagnostik
yang cocok — `ClientEventMap` hanya berisi lifecycle
koneksi/pairing/creds/prewarm, BlackBox adalah host-attached, dan
store adalah milik provider bukan klien. Jalur default tetap
terhitung via `evictionCounts()`, dan observabilitas + pemulihan
pasca-eviksi sudah dibuktikan tes Massive Update. Jejak: komentar di
konstruktor `EngineSignalProvider` + WORKLOG + laporan ini.

---

## Verifikasi akhir

- `npm run build` — **0 error** (ESM + CJS + .d.cts).
- `npm test` — **402/402 PASS, 0 fail**, berjalan sampai selesai
  (tes runtime ±34 dtk; total perintah ±103 dtk). Cek resolusi tipe
  konsumen lulus sebagai bagian dari `npm test`.
- Grep kata terlarang (`baileys|itsliaaa|ourin|whiskeysockets|zapo|
  whatsmeow`, segala kapitalisasi) atas seluruh pohon di luar
  `node_modules`/`dist`: **NIHIL** di luar baris yang
  mendokumentasikan pola grep itu sendiri di `WORKLOG.md` /
  `FOLLOWUP-REPORT.md` / `MASSIVE-UPDATE-REPORT.md` /
  `FOLLOWUP2-REPORT.md`.
- Setiap tes regresi dibuktikan GAGAL tanpa fix-nya (revert sementara
  per berkas → jalankan → pulihkan byte-identik).
- Tidak ada publish, push, remote git, koneksi WhatsApp sungguhan,
  perubahan nama/codename, atau kenaikan versi selama sesi ini.
  Pohon 2.x tidak disentuh; heartbeat ledger tidak disentuh.
