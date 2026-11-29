# AGENTS.md — aturan kerja di pohon v3

Panduan untuk agen AI dan kontributor manusia di repositori ini.
Bahasa: catatan internal (dokumen ini, WORKLOG, spec/) Bahasa Indonesia;
kode dan komentar kode Bahasa Inggris.

## Identitas & kebersihan clean-room

- Karya ini ditulis dari spesifikasi perilaku protokol (lihat `spec/`),
  bukan dari kode implementasi lain. Fakta wire (nilai token, parameter
  handshake, bentuk stanza) boleh dipakai dan wajib dirujuk ke dokumen
  spec yang mencatatnya. Struktur kode, penamaan, dan organisasi adalah
  rancangan sendiri.
- Tidak ada nama pihak ketiga di berkas, identifier, komentar, atau
  dokumen pohon ini — dalam kapitalisasi apa pun. Satu-satunya
  pengecualian adalah konstanta fakta-wire yang wajib byte-identik agar
  server menerima koneksi; setiap pengecualian tercatat dengan alasan
  protokolnya di `spec/protocol-strings-audit.md`. Di luar daftar itu,
  temuan nama pihak ketiga = cacat yang harus diperbaiki.
- Nama paket saat ini (`aunucore-v3`) adalah codename kerja, bukan nama
  produk final. Jangan mengarang nama final.
- Lisensi: AGPL-3.0 (berkas `LICENSE`). Jangan menambahkan dependensi
  yang tidak kompatibel dengan AGPL-3.0; catat setiap dependensi baru
  di `NOTICE` pada perubahan yang sama.

## Gaya kode

- TypeScript strict (strict, strictNullChecks, noUncheckedIndexedAccess,
  exactOptionalPropertyTypes, verbatimModuleSyntax semua menyala).
- Tabs, single quotes, tanpa semicolons. Named exports; default export
  hanya bila sudah ada pola sebelumnya di berkas yang sama.
- Tidak ada `any` baru. Tidak ada komentar yang mengulang isi kode —
  komentar menjelaskan *mengapa* (keanehan protokol, keputusan desain).
- Error selalu kelas terstruktur dari `src/kernel/errors.ts` (punya
  `code` stabil + pesan deskriptif). Jangan melempar TypeError/Error
  mentah untuk kegagalan data wire, jaringan, atau sesi.
- Setiap dereferensi data yang datang dari wire/peer wajib di-guard
  bentuknya dulu; nilai tipe-salah ditolak dengan error terstruktur.
- Tidak ada promise yatim: setiap promise di-await, dikembalikan, atau
  di-catch. Setiap timer/listener punya pemilik dan jalur dispose.
- Angka dari wire/config wajib disanitasi di batas (finite, rentang).

## Invarian desain (gerbang Bagian A–D dokumen persiapan)

- **A (sumber daya):** setiap koleksi punya batas + kebijakan eviksi
  tertulis; setiap listener/timer punya pemilik; `dispose()`/`end()`
  mengembalikan nol listener dan nol timer — ada tesnya.
- **B (pairing):** satu titik normalisasi material kunci di batas muat
  creds; pairing adalah mesin keadaan eksplisit; rollback selalu dari
  snapshot; penulisan creds atomik.
- **C (pipa pesan):** urutan terima terkunci dekripsi → commit →
  receipt; flush saat `end()` tidak membuang pesan ber-receipt secara
  diam-diam; kunci dedup ber-namespace chat+pengirim+arah+id; kunci
  per-chat dengan batas waktu + watchdog, bukan transaksi global;
  retry berbatas + dead-letter teramati.
- **D (konten):** tipe konten spec-first — tidak ada tipe tanpa entri
  katalog + vektor emas di `spec/content-catalog.md`; paritas
  generate↔relay adalah satu fungsi.

## Paket dual ESM + CommonJS — hazard

Paket ini terbit sebagai ESM dan CommonJS dari satu sumber. Node dapat
memuat DUA salinan modul (satu per sistem modul) dalam proses yang sama.
Karena itu: **dilarang state singleton tingkat modul** yang diasumsikan
tunggal lintas salinan. Semua state hidup di instance kelas yang dibuat
eksplisit oleh pemakai. Konstanta murni (tabel, string) boleh tingkat
modul karena tidak berubah.

## Uji

- `npm test` = build dual + `node --test test/` + cek resolusi tipe.
- Tes kernel berjalan offline terhadap fake-server rig sendiri
  (`test/helpers/`). Tidak ada tes yang menyentuh jaringan sungguhan.
- Setiap perbaikan bug protokol/lifecycle wajib disertai tes regresi
  yang gagal tanpa perbaikan itu.
