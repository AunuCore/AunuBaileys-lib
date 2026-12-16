# Fragmen Katalog Fase 2 — Konstruktor Modern (D-1481-D)

Fragmen ini adalah entri katalog untuk keluarga konstruktor modern
D-1481-D. Fragmen ini TIDAK menggantikan `spec/content-catalog.md`;
koordinator menggabungkannya ke katalog utama. Bahasa dokumen:
Bahasa Indonesia, mengikuti templat entri katalog utama (Bagian 2).

## Fakta tercatat yang menjadi satu-satunya dasar

Recon-1481 (bagian D-1481-D) hanya mencatat NAMA fungsi konstruktor
pada sisi donor, dalam satu baris alokasi. Recon itu secara eksplisit
menyatakan rincian sisi donor bersandar pada diseksi worker dan
verifikasi per-fungsi TIDAK dilakukan — catatan alokasi, bukan
implementasi terverifikasi. Tidak ada nomor field, tidak ada layout
sub-pesan, tidak ada batas/kap, tidak ada enum, dan tidak ada vektor
yang tercatat untuk satu pun konstruktor di bawah. Katalog utama dan
pohon `src/` juga tidak memuat bentuk-bentuk ini (0 hit, diverifikasi
induk pada recon-1481).

Konsekuensi (invarian D + aturan kejujuran pohon): setiap konstruktor
di bawah berstatus **DEFERRED** — bentuk wire tak tercatat di
recon-1481. Mengarang nomor field atau hex vektor emas untuk bentuk
ini dilarang. Yang dibangun pada Fase 2 hanyalah permukaan jujur di
`src/services/modern-constructors.ts`: masukan pemanggil divalidasi
secara terstruktur (batas koleksi, sanitasi angka, kunci pesan), lalu
konstruktor menolak dengan error terstruktur
`content/modern-constructor-deferred` per konstruktor — tidak ada
byte yang pernah dihasilkan, tidak ada yang dibuang senyap.

Bidang masukan pada kolom "Aturan generate" di bawah adalah bidang
DESKRIPTIF sisi pemanggil (rancangan API sendiri, bukan fakta wire):
dipakai hanya untuk validasi sebelum penolakan DEFERRED.

## Entri per konstruktor

#### Konstruktor pertanyaan (question)

| Kolom | Isi |
|---|---|
| Nama bentuk | question message / response / reply (keluarga konstruktor pertanyaan) |
| Kunci konten publik | (belum ada — DEFERRED) |
| Bentuk proto | TIDAK TERCATAT di recon-1481 |
| Aturan generate | Masukan deskriptif tervalidasi: `text` string tidak kosong wajib; `options` opsional larik string tidak kosong, maks 64. Sesudah validasi: ditolak DEFERRED |
| Syarat relay | Tidak dapat ditetapkan — bentuk wire tak tercatat di recon-1481 |
| Syarat kutipan dan sebutan | Tidak tercatat |
| Peringatan render | Tidak tercatat |
| Aturan pengalamatan | Tidak tercatat |
| Status vektor | Belum ada — DEFERRED: bentuk wire tak tercatat di recon-1481; vektor emas tidak ditulis karena akan menjadi karangan |

#### Konstruktor komentar (comment)

| Kolom | Isi |
|---|---|
| Nama bentuk | comment message |
| Kunci konten publik | (belum ada — DEFERRED) |
| Bentuk proto | TIDAK TERCATAT di recon-1481 |
| Aturan generate | Masukan deskriptif tervalidasi: `text` string tidak kosong wajib; `targetId` opsional string tidak kosong. Sesudah validasi: ditolak DEFERRED |
| Syarat relay | Tidak dapat ditetapkan — bentuk wire tak tercatat di recon-1481 |
| Syarat kutipan dan sebutan | Tidak tercatat |
| Peringatan render | Tidak tercatat |
| Aturan pengalamatan | Tidak tercatat |
| Status vektor | Belum ada — DEFERRED: bentuk wire tak tercatat di recon-1481 |

#### Konstruktor tambah opsi poll (poll-add-option)

| Kolom | Isi |
|---|---|
| Nama bentuk | poll add option message |
| Kunci konten publik | (belum ada — DEFERRED). Bentuk ini BUKAN pembuatan poll (field 64, sudah terisi di katalog utama) dan bukan vote poll (field 50) |
| Bentuk proto | TIDAK TERCATAT di recon-1481 |
| Aturan generate | Masukan deskriptif tervalidasi: `pollKey` kunci pesan lengkap (chat + id tidak kosong — bentuk kunci yang sama dengan yang dipakai encoder bersama); `options` larik 1..64 string tidak kosong. Sesudah validasi: ditolak DEFERRED |
| Syarat relay | Tidak dapat ditetapkan — bentuk wire tak tercatat di recon-1481 |
| Syarat kutipan dan sebutan | Kunci pembuatan poll adalah referensi; perlakuan contextInfo tidak tercatat |
| Peringatan render | Tidak tercatat |
| Aturan pengalamatan | Tidak tercatat |
| Status vektor | Belum ada — DEFERRED: bentuk wire tak tercatat di recon-1481 |

#### Konstruktor undangan peristiwa (event-invite)

| Kolom | Isi |
|---|---|
| Nama bentuk | event invite message |
| Kunci konten publik | (belum ada — DEFERRED). Bentuk ini BUKAN peristiwa (field 75) dan bukan undangan grup (field 28), keduanya sudah terisi di katalog utama |
| Bentuk proto | TIDAK TERCATAT di recon-1481 |
| Aturan generate | Masukan deskriptif tervalidasi: `eventName` string tidak kosong wajib; `invitees` opsional larik string tidak kosong, maks 64. Sesudah validasi: ditolak DEFERRED |
| Syarat relay | Tidak dapat ditetapkan — bentuk wire tak tercatat di recon-1481 |
| Syarat kutipan dan sebutan | Tidak tercatat |
| Peringatan render | Tidak tercatat |
| Aturan pengalamatan | Tidak tercatat |
| Status vektor | Belum ada — DEFERRED: bentuk wire tak tercatat di recon-1481 |

#### Konstruktor panggilan terjadwal (scheduled-call)

| Kolom | Isi |
|---|---|
| Nama bentuk | scheduled call creation / edit message |
| Kunci konten publik | (belum ada — DEFERRED) |
| Bentuk proto | TIDAK TERCATAT di recon-1481 (varian buat dan edit sama-sama tidak tercatat) |
| Aturan generate | Masukan deskriptif tervalidasi: `startTime` angka wajib, disanitasi finite dan positif; `mode` opsional `create`/`edit` (bawaan `create`); mode `edit` wajib `callId` string tidak kosong. Sesudah validasi: ditolak DEFERRED |
| Syarat relay | Tidak dapat ditetapkan — bentuk wire tak tercatat di recon-1481 |
| Syarat kutipan dan sebutan | Tidak tercatat |
| Peringatan render | Tidak tercatat |
| Aturan pengalamatan | Tidak tercatat |
| Status vektor | Belum ada — DEFERRED: bentuk wire tak tercatat di recon-1481 |

#### Konstruktor sebutan status (status-mention)

| Kolom | Isi |
|---|---|
| Nama bentuk | status mention message |
| Kunci konten publik | `statusMention` + `buildStatusMentionMessage` — TERALOKASI (HB-1082, bukti donor run-2935); entri penuh + vektor emas di `spec/content-catalog.md` |
| Bentuk proto | Pesan protokol field 12: key status (field 1), type 25 (STATUS_MENTION_MESSAGE); stempel messageSecret selalu; meta stanza mentioned_users + is_status_mention/is_group_status_mention. Nomor field amplop donor tidak tercatat — pemberitahuan terenkode telanjang |
| Aturan generate | `statusKey` lengkap wajib; `mentions` 1..64 alamat pengguna/grup; `group` boolean opsional |
| Syarat relay | Parse type 25 wajib kunci lengkap; relay membangun ulang pemberitahuan + stempel |
| Syarat kutipan dan sebutan | Bukan pratinjau kutipan |
| Peringatan render | Meta stanza wajib terpasang agar sebutan dirender |
| Aturan pengalamatan | Status ke `status@broadcast`; pemberitahuan per target |
| Status vektor | Terverifikasi di katalog utama (vektor `status-mention-notice`) |

#### Konstruktor jawaban pertanyaan status (question-answer)

| Kolom | Isi |
|---|---|
| Nama bentuk | status question answer message |
| Kunci konten publik | (belum ada — DEFERRED) |
| Bentuk proto | TIDAK TERCATAT di recon-1481 |
| Aturan generate | Masukan deskriptif tervalidasi: `answer` string tidak kosong wajib. Sesudah validasi: ditolak DEFERRED |
| Syarat relay | Tidak dapat ditetapkan — bentuk wire tak tercatat di recon-1481 |
| Syarat kutipan dan sebutan | Tidak tercatat |
| Peringatan render | Tidak tercatat |
| Aturan pengalamatan | Tidak tercatat |
| Status vektor | Belum ada — DEFERRED: bentuk wire tak tercatat di recon-1481 |

#### Konstruktor add-yours status (addYours)

| Kolom | Isi |
|---|---|
| Nama bentuk | status add-yours association |
| Kunci konten publik | (belum ada — DEFERRED) |
| Bentuk proto | TIDAK TERCATAT di recon-1481 |
| Aturan generate | Masukan deskriptif tervalidasi: `prompt` string tidak kosong wajib. Sesudah validasi: ditolak DEFERRED |
| Syarat relay | Tidak dapat ditetapkan — bentuk wire tak tercatat di recon-1481 |
| Syarat kutipan dan sebutan | Tidak tercatat |
| Peringatan render | Tidak tercatat |
| Aturan pengalamatan | Tidak tercatat |
| Status vektor | Belum ada — DEFERRED: bentuk wire tak tercatat di recon-1481 |

#### Konstruktor audiens status (audience)

| Kolom | Isi |
|---|---|
| Nama bentuk | status audience (faset audiens dari metadata audiens status) |
| Kunci konten publik | (belum ada — DEFERRED). Recon-1481 mencatat audiens dan metadata sebagai SATU nama fungsi gabungan; pemisahan wire antara faset audiens dan faset metadata TIDAK tercatat |
| Bentuk proto | TIDAK TERCATAT di recon-1481 |
| Aturan generate | Masukan deskriptif tervalidasi: `participants` larik 1..64 string tidak kosong wajib. Sesudah validasi: ditolak DEFERRED |
| Syarat relay | Tidak dapat ditetapkan — bentuk wire tak tercatat di recon-1481 |
| Syarat kutipan dan sebutan | Tidak tercatat |
| Peringatan render | Tidak tercatat |
| Aturan pengalamatan | Tidak tercatat |
| Status vektor | Belum ada — DEFERRED: bentuk wire tak tercatat di recon-1481 |

#### Konstruktor metadata status (metadata)

| Kolom | Isi |
|---|---|
| Nama bentuk | status audience metadata (faset metadata dari metadata audiens status) |
| Kunci konten publik | (belum ada — DEFERRED). Sama seperti faset audiens: satu nama gabungan tercatat di recon-1481, tanpa pemisahan wire yang tercatat |
| Bentuk proto | TIDAK TERCATAT di recon-1481 |
| Aturan generate | Masukan deskriptif tervalidasi: `entries` objek tidak kosong wajib, maks 64 entri, kunci dan nilai string tidak kosong. Sesudah validasi: ditolak DEFERRED |
| Syarat relay | Tidak dapat ditetapkan — bentuk wire tak tercatat di recon-1481 |
| Syarat kutipan dan sebutan | Tidak tercatat |
| Peringatan render | Tidak tercatat |
| Aturan pengalamatan | Tidak tercatat |
| Status vektor | Belum ada — DEFERRED: bentuk wire tak tercatat di recon-1481 |

## Syarat pencabutan status DEFERRED (per konstruktor, sendiri-sendiri)

Status satu konstruktor hanya boleh dicabut bila, untuk konstruktor
itu sendiri, tersedia fakta wire tercatat baru (nomor field pembawa,
layout sub-pesan, aturan generate/relay) dari sumber protokol yang
dapat dirujuk — lalu entri ini diperbarui, vektor emas nyata ditulis
dari encoder v3, dan uji round-trip generate↔parse ditambahkan pada
perubahan yang sama. Pencabutan satu konstruktor tidak mencabut
status konstruktor lain.
