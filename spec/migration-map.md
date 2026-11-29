# Peta Migrasi 2.x → v3 — Kerangka Tabel Pemetaan Inventaris

Status: Spesifikasi Fase 0 — draf kerja lokal
Tanggal: 27 November 2026

## 1. Tujuan dan cara memakai dokumen ini

Dokumen ini adalah kerangka tabel pemetaan dari inventaris permukaan API 2.x ke rancangan v3. Ia dipersiapkan sejak awal dan diperbarui pada perubahan yang sama dengan setiap keputusan paritas — bukan ditulis ulang di akhir.

Angka inventaris acuan (dari inventaris permukaan 2.x, 26 November 2026):

| Permukaan | Jumlah |
|---|---|
| Ekspor runtime tingkat paket | 458 nama |
| Metode soket (semua lapisan, termasuk eksperimental) | ±282 |
| Tipe publik | 163 |
| Peristiwa | 39 |
| Opsi konfigurasi soket | 46 |
| Bentuk konten pesan | ±31 |

Dokumen ini sengaja **tidak** mengisi ratusan baris satu per satu pada Fase 0. Isinya: struktur tabel per kategori, kolom status, contoh pola terisi per kategori, matriks kehilangan auth-state, dan aturan penamaan. Pengisian penuh adalah pekerjaan Fase 2.

## 2. Aturan kolom nama-lama

- Kolom nama-lama konkret **tidak hidup di pohon v3**. Identifier API lama yang mengandung kata terlarang tidak ditulis di dokumen mana pun di pohon ini, dalam kapitalisasi apa pun.
- Di pohon ini, butir lama dirujuk dengan deskripsi generik (misalnya "fungsi pembuat soket 2.x", "pengambil versi web terbaru 2.x").
- Tabel pemetaan konkret — deskripsi di sini ↔ nama lama persis ↔ nama v3 persis — disimpan di dokumen panduan migrasi yang hidup **di luar pohon v3**, bersama alat konverter sesi pada Fase 3. Panduan itulah yang dibaca pemakai yang bermigrasi; pohon v3 sendiri tetap bersih.

## 3. Kolom status dan artinya

Setiap butir inventaris mendapat satu status:

| Status | Arti |
|---|---|
| Sama | Konsep dan bentuk pemakaian dipertahankan; nama v3 dapat berbeda tetapi pemetaan bersifat mekanis |
| Ganti nama | Kemampuan sama, nama v3 baru mengikuti penamaan orisinal v3 |
| Dirancang ulang | Kemampuan dipertahankan tetapi bentuk API berubah karena invarian v3 (mesin keadaan, pipa terkunci, anggaran sumber daya, spec-first) |
| Dibuang | Tidak dibawa ke v3, dengan alasan tertulis per butir |

Alasan wajib diisi untuk status Dirancang ulang dan Dibuang. Baris tanpa alasan tidak sah.

## 4. Struktur tabel per kategori

### 4.1 Ekspor runtime (458)

Kolom: Deskripsi butir lama | Kelompok modul lama (generik) | Padanan v3 (deskripsi/nama usulan) | Status | Alasan.

Kelompok modul lama dirujuk generik: inti pesan, media, codec biner, sinkronisasi pengguna, metrik, store, utilitas, pembangun (builder), lapisan identitas, dan helper eksperimental milik sendiri.

### 4.2 Metode soket per domain (±282)

Satu sub-tabel per domain layanan, mengikuti pengelompokan inventaris:

| Domain | Perkiraan jumlah di 2.x | Catatan pemetaan |
|---|---|---|
| Koneksi dan transport | 24 | Sebagian menjadi permukaan kernel, bukan metode publik per-soket |
| Chat, presence, privasi (keluarga app-state/USync) | ±40 | Dua keluarga privasi yang mirip nama di 2.x wajib dibedakan eksplisit di v3 |
| Grup | ±20 | — |
| Pengiriman pesan | ±14 | Tunduk pada invarian pipa; beberapa metode tingkat rendah menjadi internal |
| Newsletter | ±19 | — |
| Bisnis dan katalog | ±9 | — |
| Komunitas | ±25 | — |
| GraphQL / Meta AI | 17 | Seluruh lapisan belum terdokumentasi di 2.x; di v3 masuk katalog layanan sejak awal |
| Interop | 21 metode + 3 konstanta | — |
| Akun terkelola dan passkey pembayaran | 20 + konstanta | — |
| Registrasi, kata sandi, passkey akun | 20 + konstanta | Berdekatan dengan mesin keadaan pairing; batas keduanya ditetapkan di Fase 1 |
| Lapisan privasi Mex | 7 + konstanta | Jangan digabung diam-diam dengan keluarga privasi app-state |
| Transport Mex | 1 primitif | Kemungkinan internal di v3 |
| Eksperimental milik sendiri (`aunu*`) | 35 metode + properti soket | Lihat Bagian 6 |

Kolom sub-tabel: Deskripsi metode lama | Padanan v3 | Status | Alasan.

### 4.3 Tipe publik (163)

Kolom: Keluarga tipe lama (generik) | Padanan v3 | Status | Alasan. Tipe yang merupakan bentuk protobuf dirujuk ke skema yang dipelihara v3; tipe kontrak API (kunci pesan, konfigurasi, kejadian) dirancang sebagai tipe v3 sendiri.

### 4.4 Peristiwa (39)

Kolom: Deskripsi peristiwa lama | Nama peristiwa v3 (usulan) | Status | Perubahan payload. Peristiwa internal mentah yang di 2.x bocor sebagai permukaan tidak otomatis menjadi peristiwa publik v3.

### 4.5 Opsi konfigurasi (46)

Kolom: Deskripsi opsi lama | Padanan v3 | Status | Nilai bawaan berubah? Opsi yang di 2.x ada di tipe tetapi tidak didukung implementasi (misalnya mode yang ditolak saat runtime) dipetakan sebagai Dibuang dengan alasan, bukan dibawa sebagai opsi mati.

### 4.6 Bentuk konten (±31)

Pemetaan bentuk konten hidup di katalog konten (dokumen katalog tipe konten, Bagian 5), bukan diduplikasi di sini. Dokumen ini hanya mencatat aturannya: setiap bentuk 2.x mempunyai tepat satu baris status di katalog v3.

### 4.7 Metode eksperimental milik sendiri

Lihat Bagian 6.

## 5. Tabel ganti nama awal — contoh pola

Contoh berikut menetapkan pola penamaan; nama final menunggu keputusan pemilik nama. Kata "usulan" berarti belum final.

| Butir lama (deskripsi generik) | Padanan v3 (usulan) | Status | Alasan |
|---|---|---|---|
| Fungsi pembuat soket 2.x (ekspor utama, bawaan dan bernama) | `createClient` (usulan, menunggu nama final) | Ganti nama | Nama lama mengandung kata terlarang; konsep dipertahankan sebagai satu-satunya pintu membuat klien |
| Pengambil versi web terbaru 2.x (mengambil versi aplikasi web terkini dari layanan) | Fungsi versi ter-pin: membaca versi yang ter-pin pada rilis, tanpa pengambilan saat runtime | Dirancang ulang | Kebijakan pinning versi (dokumen codec Bagian 11): library tidak mengambil skema/versi saat berjalan |
| Pabrik auth-state multi-berkas 2.x | Pabrik store creds berkas v3 dengan penulisan atomik dan snapshot bawaan | Dirancang ulang | Invarian mesin keadaan pairing Bagian 8 |
| Pabrik auth-state dengan cadangan last-known-good 2.x | Digabung ke pabrik store creds v3 sebagai perilaku bawaan, bukan varian terpisah | Dirancang ulang | Satu jalur penyimpanan menutup kelas rollback hapus-di-tempat |
| Pembuat store memori 2.x | Store memori v3 berbatas anggaran (dokumen anggaran sumber daya) | Dirancang ulang | Invarian anggaran: store bawaan tidak menahan riwayat tanpa batas |
| Fungsi unduh media dari pesan 2.x | Fungsi unduh media v3 dengan kegagalan eksplisit dan retry dalam proses yang sama | Dirancang ulang | Invarian pipa Bagian 7 |
| Konstanta versi bawaan hasil generasi 2.x | Berkas data versi ter-pin v3 yang diperbarui lewat proses regenerasi terdokumentasi | Ganti nama | Mengikuti kebijakan pinning |
| Helper kompatibilitas fork pada ekspor root 2.x | Tidak ada padanan | Dibuang | Kompatibilitas fork pihak ketiga bukan permukaan v3 |
| Emit internal stanza mentah 2.x | Bukan permukaan publik; akses stanza mentah hanya lewat perekam sesi resmi | Dibuang (dari publik) | Permukaan internal tidak diwariskan sebagai API |

## 6. Metode eksperimental milik sendiri (`aunu*`)

Awalan `aunu*` adalah nama milik AunuCore sendiri dan boleh ditulis di pohon ini.

Disposisi per metode ditetapkan di Fase 2 dengan status yang sama (dipertahankan / ganti nama mengikuti skema penamaan v3 / dibuang + alasan), dengan aturan:

- Kemampuan khas yang menjadi pembeda produk — perekam sesi, pemanasan sesi, penjaga sesi (watchdog), penanganan LID, kartu dan widget rich, penanda air, pesan hantu/sebutan tersembunyi, dan keluarga pembangun CTA serta widget terstruktur — dinilai sebagai fitur kernel atau layanan resmi v3, bukan tempelan eksperimental, bila dipertahankan.
- Metode yang bergantung pada cabang protokol yang hilang atau tidak terbukti tampil di penerima tidak dipertahankan sebelum lulus gerbang katalog konten.
- Properti soket pendamping (store LID, handler, penjaga anti-penyalahgunaan, sentinel, filter abaikan, watchdog) dipetakan bersama metode yang memakainya, bukan terpisah.
- Helper mandiri dari modul yang sama (misalnya pembuat URL aset emoji) dipetakan sebagai utilitas, bukan metode soket.

## 7. Matriks kehilangan auth-state

Konverter sesi Fase 3 memindahkan auth-state 2.x ke store v3. Matriks kehilangan ditetapkan sejak Fase 0:

| Komponen sesi | Berpindah utuh? | Catatan |
|---|---|---|
| Creds: kunci identitas penandatanganan | Ya | Lewat gerbang normalisasi material kunci v3 |
| Creds: kunci noise statis | Ya | Sama seperti di atas |
| Creds: ID registrasi, info `me`, rahasia ADV, rincian akun | Ya | Field generik yang sama ada di skema creds v3 (dokumen mesin keadaan pairing Bagian 7) |
| Kunci pre-key dan kunci bertanda | Ya | Dipindahkan sebagai data kunci ternormalisasi |
| Sesi enkripsi per peer (PN) | Ya | Pola pemindahan sesi utuh tanpa pemindaian ulang sudah terbukti ada di ekosistem |
| Sesi enkripsi per peer (LID) dan pemetaan LID↔PN | Ya, bila tersimpan di store lama | Bila pemetaan tidak tersimpan, ia dibangun ulang dari lalu lintas; sesi PN tidak terpengaruh |
| Sesi grup (kunci pengirim grup) | Ya, bila tersimpan | Bila tidak, distribusi ulang kunci grup terjadi alami saat pesan grup berikutnya |
| State aplikasi (app-state) dan penanda sinkronisasi | Sebagian | Kunci dan versi state berpindah; penanda kemajuan sinkronisasi riwayat dapat diatur ulang, yang berarti sinkronisasi riwayat dapat terpicu ulang satu kali — bukan kehilangan data akun |
| Cache proses: cache media, cache metadata grup, dedup, antrean retry | Tidak, dan tidak perlu | Cache dibangun ulang saat berjalan; antrean retry lama yang belum selesai tidak dipindahkan — dicatat sebagai kehilangan yang diterima |
| Tantangan pairing yang sedang berjalan | Tidak | Pairing yang belum selesai di 2.x diselesaikan di 2.x atau dimulai ulang di v3; tidak ada migrasi di tengah mesin keadaan |
| Creds yang rusak atau parsial di store lama | Tidak dijamin | Konverter menolak dengan laporan terstruktur per field; pairing ulang adalah jalur pemulihan yang dinyatakan |

Kesimpulan matriks: sesi yang sehat berpindah tanpa pairing ulang. Pairing ulang hanya untuk creds rusak/parsial dan pairing yang belum selesai — keduanya dinyatakan eksplisit, bukan ditemukan pengguna secara diam-diam.

## 8. Kebijakan dukungan dan pilot

- Urutan pilot migrasi: bot milik sendiri yang lebih kecil lebih dulu, lalu bot utama; kriteria rollback tertulis sebelum pilot dimulai (diperinci pada Fase 3).
- Jendela perawatan lini 2.x dan kriteria akhirnya mengikuti dokumen rencana induk; tabel pemetaan ini tidak menetapkan tanggal.

## Hutang verifikasi

- Pengisian penuh 458 baris ekspor, ±282 baris metode, dan baris tipe/peristiwa/opsi adalah pekerjaan Fase 2; kerangka Fase 0 ini tidak mengklaim satu pun baris konkret selain contoh pola Bagian 5.
- Nama final library dan nama `createClient` menunggu keputusan pemilik nama; semua nama v3 di dokumen ini berstatus usulan.
- Kolom nama-lama konkret hanya dapat diverifikasi terhadap dokumen panduan migrasi di luar pohon v3 pada Fase 3; keberadaannya di luar pohon adalah ketetapan, bukan hutang teknis.
