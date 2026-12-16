# Codec Wire: Binary Node dan Framing Transport — Library WhatsApp Independen AunuCore v3

Status: Spesifikasi Fase 0 — draf kerja lokal
Tanggal: 27 November 2026

## 1. Tujuan dan sumber kebenaran

Dokumen ini adalah spesifikasi lengkap codec binary node dan framing transport generasi v3, ditulis dari fakta protokol yang teramati dan tercatat. Angka dan aturan di dokumen ini adalah fakta wire. Perubahan terhadapnya hanya sah lewat observasi protokol baru yang tercatat, bukan lewat preferensi implementasi.

String yang merupakan fakta wire dan dipertahankan byte-identik dirujuk silang ke dokumen audit string protokol.

## 2. Gambaran aliran byte

Satu frame transport membawa tepat satu payload. Payload node diawali 1 byte flag, lalu — bila flag tidak menandai kompresi — byte flag dibuang dan sisanya adalah encoding satu binary node. Bila bit kompresi terpasang, sisa sesudah byte flag adalah data terkompresi zlib yang harus di-inflate lebih dulu; hasil inflate kemudian di-decode sebagai satu binary node.

## 3. Framing transport

- Setiap frame diawali awalan panjang 3 byte big-endian yang menyatakan panjang payload dalam byte.
- Panjang payload maksimum menurut format: `0xFFFFFF`.
- Sisi terima menolak frame dengan panjang terdeklarasi lebih dari 10 MiB sebagai kesalahan fatal koneksi. Frame seperti itu tidak di-buffer sebagian dan tidak dicoba di-decode.
- Frame pertama pada aliran didahului header aliran: byte ASCII `WA` diikuti byte `0x06` (versi protokol aliran 6) dan byte `0x03` (versi kamus token 3).
- Bila info routing dipakai, aliran diawali: byte ASCII `ED`, byte `0x00`, byte `0x01`, awalan panjang 3 byte big-endian atas byte routing, byte routing itu sendiri, lalu header aliran `WA` di atas.
- Header aliran adalah prologue jabat tangan sesi: ia di-authenticate lebih dulu oleh sesi Noise (lihat dokumen sesi Noise).

## 4. Tabel tag

| Tag | Nilai | Arti |
|---|---|---|
| LIST_EMPTY | 0 | Daftar kosong; juga mewakili string null/undefined pada posisi string |
| DICTIONARY_0 | 236 | Token kamus dua-byte, kamus 0 |
| DICTIONARY_1 | 237 | Token kamus dua-byte, kamus 1 |
| DICTIONARY_2 | 238 | Token kamus dua-byte, kamus 2 |
| DICTIONARY_3 | 239 | Token kamus dua-byte, kamus 3 |
| INTEROP_JID | 245 | JID interop (user, device, integrator, server opsional) |
| FB_JID | 246 | JID bentuk FB (user, device uint16, server) |
| AD_JID | 247 | JID berbasis domainType (PN/LID/hosted) |
| LIST_8 | 248 | Awal daftar, ukuran 1 byte |
| LIST_16 | 249 | Awal daftar, ukuran uint16 big-endian |
| JID_PAIR | 250 | Pasangan JID (user, server) |
| HEX_8 | 251 | String terpak hex |
| BINARY_8 | 252 | Data biner/string mentah, panjang 1 byte |
| BINARY_20 | 253 | Data biner/string mentah, panjang 20-bit |
| BINARY_32 | 254 | Data biner/string mentah, panjang 32-bit |
| NIBBLE_8 | 255 | String terpak nibble |
| PACKED_MAX | 127 | Panjang karakter maksimum untuk bentuk terpak (nibble dan hex) |

Nilai 1–235 pada posisi string adalah token kamus satu-byte (Bagian 5). Nilai lain yang tidak tercantum bukan tag yang sah pada posisi tag dan menghasilkan error terstruktur saat decode.

## 5. Kamus token

### 5.1 Kamus satu-byte

- Kamus satu-byte berisi 236 entri, indeks 0 sampai 235.
- Indeks 0 adalah string kosong dan bersifat placeholder: ia tidak pernah ditulis encoder sebagai token untuk string kosong (string kosong ditulis sebagai BINARY_8 panjang 0, lihat Bagian 7).
- Byte token yang sah untuk dirujuk encoder dan diterima decoder: 1 sampai 235.

### 5.2 Kamus dua-byte

- Ada 4 kamus dua-byte, masing-masing 256 entri: kamus 0, 1, 2, dan 3.
- Encoding: byte tag DICTIONARY_n (236 + n), diikuti 1 byte indeks ke dalam kamus n.
- Token dua-byte dipakai untuk string protokol yang kurang sering dibanding token satu-byte tetapi masih layak kamus.

### 5.3 Pemeliharaan kamus

- Kamus adalah data protokol ter-pin bersama versi kamus (saat ini versi 3). Isi kamus tidak ditebak dan tidak dibuat saat runtime; ia adalah tabel tetap yang disertakan bersama implementasi dan ditinjau sebagai data.
- Perubahan isi kamus hanya terjadi bila versi kamus protokol berubah atau observasi bundle layanan menunjukkan perbedaan. Setiap perubahan kamus wajib: dicatat dengan bukti observasinya, diberi vektor uji encode/decode untuk entri yang berubah, dan dirilis sebagai perubahan protokol, bukan perubahan kode biasa.
- String kamus yang merupakan string protokol dicatat juga di dokumen audit string protokol.

## 6. Struktur binary node

Urutan tulis dan baca sebuah node:

1. **List-start.** Satu nilai ukuran: `1 + 2 × jumlah-atribut + (1 bila node mempunyai konten, selain itu 0)`.
   - Ukuran 0 → tag LIST_EMPTY, tanpa byte lanjutan.
   - Ukuran kurang dari 256 → tag LIST_8, diikuti ukuran sebagai 1 byte.
   - Selain itu → tag LIST_16, diikuti ukuran sebagai uint16 big-endian.
2. **String tag node**, ditulis dengan aturan encoding string Bagian 7.
3. **Pasangan atribut**: untuk setiap atribut, string kunci diikuti string nilai, dengan aturan encoding string yang sama.
4. **Konten opsional**, tepat satu dari:
   - string (aturan encoding string),
   - byte mentah (bentuk biner panjang-prefiks Bagian 7.5),
   - daftar node anak: list-start atas jumlah anak, lalu setiap anak sebagai node penuh secara rekursif.

### 6.1 Atribut: hanya string yang ditulis

Encoder hanya menulis atribut yang nilainya string. Atribut bernilai non-string dibuang sebelum list-start dihitung.

Keputusan ini tercatat dengan alasannya: bila atribut non-string ikut dihitung pada list-start tetapi tidak dapat ditulis, hitungan daftar menyimpang dari isi sebenarnya dan frame menjadi malformed. Membuang di batas encoder — dan mencatat pembuangan sebagai peringatan terstruktur pada jalur debug — lebih aman daripada menulis frame rusak. Decoder di sisi terima tidak perlu menebak: setiap atribut yang terbaca selalu pasangan string–string.

## 7. Encoding string — prioritas tetap

Encoder memilih bentuk pertama yang cocok menurut prioritas berikut. Decoder menerima semua bentuk.

### 7.1 Prioritas 1 — token kamus

Bila string ada di kamus satu-byte, tulis byte tokennya. Bila ada di salah satu kamus dua-byte, tulis tag DICTIONARY_n + byte indeks. Kamus satu-byte diperiksa sebelum kamus dua-byte.

### 7.2 Prioritas 2 — nibble-packed

Syarat: semua karakter adalah digit `0`–`9`, `-`, atau `.`, dan panjang string tidak lebih dari PACKED_MAX (127).

### 7.3 Prioritas 3 — hex-packed

Syarat: semua karakter adalah `0`–`9` atau `A`–`F` (huruf besar), dan panjang string tidak lebih dari PACKED_MAX (127).

### 7.4 Prioritas 4 — bentuk JID

Bila string terurai sebagai JID yang sah, tulis dalam salah satu bentuk JID Bagian 8 sesuai komponennya.

### 7.5 Prioritas 5 — mentah panjang-prefiks

- Panjang kurang dari 256 → BINARY_8 + 1 byte panjang + byte UTF-8 string.
- Panjang kurang dari 2^20 dan tidak masuk BINARY_8 → BINARY_20: panjang 20-bit; nibble atas byte pertama adalah nol (byte pertama membawa 4 bit tertinggi panjang di nibble bawahnya), diikuti byte string.
- Selain itu → BINARY_32 + panjang 32-bit big-endian + byte string.
- String kosong → BINARY_8 dengan panjang 0.
- Nilai null/undefined pada posisi string → LIST_EMPTY.

Urutan prioritas nibble sebelum hex adalah ketetapan: string digit murni memenuhi kedua syarat, dan harus selalu ter-encode sebagai nibble agar encoding bersifat deterministik dan vektor emas stabil.

## 8. Bentuk terpak (nibble dan hex)

Format bersama untuk NIBBLE_8 dan HEX_8:

- Byte tag, lalu 1 byte panjang terpak.
- Pada byte panjang: 7 bit rendah = jumlah byte terpak; bit tertinggi = penanda jumlah karakter ganjil. Bila penanda terpasang, karakter terakhir dibuang saat decode (karakter itu adalah pad).
- Setiap byte terpak membawa dua karakter: nibble tinggi lebih dulu, lalu nibble rendah.
- Nilai pad adalah 15.

Pemetaan karakter:

| Bentuk | Karakter → nilai |
|---|---|
| Nibble | `0`–`9` → 0–9; `-` → 10; `.` → 11 |
| Hex | `0`–`9`, `A`–`F` → 0–15 |

Decoder menolak nilai nibble yang tidak terpetakan untuk bentuk nibble (12, 13, 14 pada posisi karakter nyata; 15 hanya sah sebagai pad akhir).

## 9. Bentuk JID

### 9.1 JID_PAIR (250)

- String user — atau LIST_EMPTY bila user kosong — diikuti string server.
- Bentuk umum untuk JID pengguna dan grup biasa.
- Alamat server telanjang (domain server itu sendiri sebagai `to` iq server-bound) adalah JID_PAIR dengan user kosong: `fa 00 <token server>` (`s.whatsapp.net` = token tunggal 3, `g.us` = token tunggal 28). HB-1035 addendum 32 mengoreksi addendum 14: pembacaan bentuk token polos (`03`) gugur oleh penelusuran encoder donor, yang menulis alamat server sebagai JID_PAIR user kosong; diag. 11 membuktikan server menerima bentuk ini tanpa regresi (syncd teratasi, offline batch terkirim), dan addendum 38 menggugurkannya sebagai pembeda ping — bentuk ini mendarat sebagai penyelarasan donor. Bagian server pada JID_PAIR ditulis sebagai nama server polos (tokennya atau string mentah), tidak pernah sebagai JID_PAIR bersarang. Alamat server terdecode sebagai `'@s.whatsapp.net'`; pengikatan respons membuang `@` di kedua sisi sehingga ejaan telanjang dan ejaan `@` terikat satu sama lain. Atribut iq yang dikirim klien berurutan `id, to, type, xmlns`.

### 9.2 AD_JID (247)

- Byte domainType, lalu byte device, lalu string user.
- Pemetaan domainType → server yang diturunkan:

| domainType | Makna | Server turunan |
|---|---|---|
| 0 | Nomor telepon (PN) | `s.whatsapp.net` (bawaan) |
| 1 | LID | `lid` |
| 128 | Hosted PN | `hosted` |
| 129 | Hosted LID | `hosted.lid` |

- domainType lain menghasilkan error terstruktur saat decode.

### 9.3 FB_JID (246)

- String user, lalu device sebagai uint16, lalu string server.

### 9.4 INTEROP_JID (245)

- String user, lalu device sebagai uint16, lalu integrator sebagai uint16, lalu string server opsional.
- Bila pembacaan server gagal atau tidak ada, server diturunkan sebagai `interop`.

### 9.5 Domain JID yang dikenal

Domain yang sah pada posisi server JID mencakup, antara lain: `s.whatsapp.net`, `lid`, `hosted`, `hosted.lid`, `g.us`, `broadcast`, `newsletter`, dan `interop`. Daftar dan alasan byte-identiknya ada di dokumen audit string protokol. Decoder tidak menolak domain di luar daftar ini secara membabi buta — domain baru adalah data, bukan kesalahan — tetapi encoder hanya menghasilkan domain yang dikenalnya.

## 10. Guard decoder

Decoder wajib menegakkan semua guard berikut; pelanggaran menghasilkan error terstruktur deskriptif, bukan hasil parsial:

1. Pemeriksaan akhir-aliran pada setiap pembacaan: membaca melewati akhir buffer selalu error, tidak pernah nilai bawaan.
2. Panjang 32-bit diakumulasi sebagai bilangan tak bertanda (unsigned); tidak ada luapan ke negatif.
3. Kedalaman rekursi node maksimum 512.
4. Hasil inflate maksimum 128 MiB; aliran terkompresi yang mengembang melewati batas itu ditolak utuh.
5. Ukuran list-start harus konsisten dengan sisa buffer secara aritmetika sebelum alokasi dilakukan; tidak ada alokasi berdasarkan panjang yang belum diperiksa.
6. Byte flag frame: hanya bit `0x02` yang bermakna (payload terkompresi zlib). Selain bit itu, byte flag dibuang sebelum decode node dimulai.

## 11. Kebijakan pinning versi

- Versi kamus token saat ini: 3. Versi protokol aliran saat ini: 6. Keduanya ter-pin di header aliran dan di tabel kamus.
- Versi aplikasi web layanan di-pin pada nilai yang tercatat di konfigurasi rilis dan dipantau perubahannya. Dokumen Fase 0 ini mencatat kebijakan pinning, bukan angka versi web yang berubah-ubah.
- Proses regenerasi skema protobuf dan pemantauan versi: observasi bundle aplikasi web yang ter-pin → ekstrak perbedaan skema dan kamus → catat perbedaan sebagai usulan perubahan protokol → perbarui vektor emas → rilis sebagai perubahan protokol dengan catatan observasi. Tidak ada regenerasi senyap saat runtime; library tidak pernah mengunduh skema atau kamus saat berjalan.
- Ketidakcocokan versi yang terdeteksi dari server (misalnya kamus yang tidak dikenal) adalah error terstruktur tingkat koneksi, bukan tebakan decode.

## Hutang verifikasi

- Isi lengkap 236 entri kamus satu-byte dan 4 × 256 entri kamus dua-byte adalah data tabel yang disertakan bersama implementasi Fase 1 dari observasi yang sudah tercatat; dokumen ini menetapkan struktur dan aturannya. Entri individual yang belum terkonfirmasi silang terhadap bundle ter-pin dicatat sebagai hutang verifikasi Fase 2 per entri di berkas data kamus, bukan di dokumen ini.
- Perlakuan decoder terhadap bit flag selain `0x02` pada versi protokol mendatang adalah hutang verifikasi Fase 2; untuk versi ter-pin saat ini, aturannya adalah dibuang seperti tertulis di Bagian 10 butir 6.
