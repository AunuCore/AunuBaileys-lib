# Mesin Keadaan Pairing — Library WhatsApp Independen AunuCore v3

Status: Spesifikasi Fase 0 — draf kerja lokal
Tanggal: 27 November 2026

## 1. Tujuan dan ruang lingkup

Dokumen ini menetapkan pairing sebagai mesin keadaan eksplisit untuk generasi v3. Pairing adalah proses mengikat identitas klien baru ke akun layanan sampai server mengakui perangkat tersebut sebagai perangkat pendamping yang terdaftar.

Tidak ada jalur pairing yang boleh berjalan di luar mesin keadaan ini. Setiap keadaan bernama, setiap transisi bernama, setiap kegagalan pada transisi mempunyai jalur pemulihan yang terdefinisi, dan keadaan yang tersimpan di disk selalu cukup untuk melanjutkan proses sesudah proses mati.

Dokumen ini adalah spesifikasi perilaku, bukan kode.

## 2. Bukti kelas kegagalan dari lini 2.x

Kelas berikut menjadi batasan desain. Rujukan hanya memakai nomor catatan internal:

- HB-494: material kunci pairing diterima dalam satu encoding, lalu dipakai mentah di jalur lain tanpa normalisasi.
- HB-191 faset 2: rollback yang menghapus identitas di tempat, tanpa snapshot, sehingga identitas hilang di disk.
- HB-428 dan HB-243: jalur keberhasilan pairing dan rantai kode QR yang rapuh bila urutan penulisan disk dan emisi kejadian tidak terkunci.
- Pelajaran operasional dari bot milik sendiri: percobaan beruntun yang gagal dapat menempel secara permanen pada satu proses, sehingga hanya restart manual yang memulihkan. Pola menempel permanen itu dilarang di v3.

## 3. Prinsip invarian

1. Satu mesin keadaan, satu pemilik transisi. Hanya pemilik sesi yang boleh mengubah keadaan pairing.
2. Satu titik normalisasi material kunci. Semua material kunci masuk melalui satu gerbang normalisasi di batas muat creds (lihat Bagian 7).
3. Penulisan disk atomik dan terurut terhadap emisi kejadian. Disk tidak pernah tertinggal dari memori pada transisi yang sudah diumumkan.
4. Rollback selalu dari snapshot. Tidak ada penghapusan di tempat atas field identitas.
5. Resume adalah perilaku normal, bukan pengecualian. Proses mati di tahap mana pun harus dapat dilanjutkan dari keadaan tersimpan.
6. Batas percobaan terukur dan pulih sendiri. Tidak ada latch permanen.
7. Kegagalan menghasilkan error terstruktur deskriptif: keadaan asal, pemicu, transisi, penyebab yang diklasifikasikan, dan tindakan pemulihan yang disarankan. Bukan error mentah dari lapisan bawah.

## 4. Daftar keadaan

| Keadaan | Arti | Persisten di disk? |
|---|---|---|
| `idle` | Belum ada upaya pairing; creds kosong atau belum pernah dibuat | Ya, sebagai keadaan awal |
| `connecting` | Transport sedang dibuka; header aliran dan framing awal sedang dinegosiasikan | Ya, dengan penanda upaya |
| `handshake` | Jabat tangan sesi terenkripsi sedang berjalan; identitas server sedang diverifikasi | Tidak perlu rincian kriptografi; cukup penanda tahap |
| `awaiting-scan` | Tantangan visual (kode QR) aktif dan menunggu dipindai perangkat utama | Ya: nomor seri tantangan, waktu terbit, waktu kedaluwarsa |
| `awaiting-code` | Kode pairing alfanumerik aktif dan menunggu dimasukkan di perangkat utama | Ya: referensi kode ter-hash atau terenkripsi, waktu terbit, waktu kedaluwarsa |
| `validating` | Server sedang memvalidasi hasil pindai atau kode; klien menunggu keputusan | Ya |
| `registered` | Perangkat terdaftar; creds lengkap dan diakui server | Ya: creds lengkap |
| `failed` | Upaya terakhir gagal dengan penyebab terklasifikasi; belum diputuskan apakah dapat dicoba lagi | Ya: penyebab, jumlah percobaan, jendela percobaan |
| `recovering` | Pemulihan sedang berjalan: memuat snapshot, memvalidasi creds parsial, atau menjadwalkan percobaan berikutnya | Ya |
| `closed` | Sesi ditutup secara sengaja oleh pemanggil; bukan kegagalan | Ya, sebagai penanda akhir sesi proses ini |

Catatan: `registered` adalah satu-satunya keadaan di mana layanan domain di lapisan atas boleh mulai bekerja. Keadaan lain tidak boleh memancarkan pesan aplikasi.

## 5. Tabel transisi

| Dari | Pemicu | Ke | Aksi wajib |
|---|---|---|---|
| `idle` | Permintaan mulai pairing (mode pindai) | `connecting` | Buat creds awal melalui gerbang normalisasi; ambil snapshot kosong; catat penanda upaya |
| `idle` | Permintaan mulai pairing (mode kode) | `connecting` | Sama seperti di atas, dengan mode tercatat sebagai kode |
| `idle` | Creds lengkap ditemukan saat muat | `registered` | Validasi bentuk semua field; lewati pairing |
| `idle` | Creds parsial ditemukan saat muat | `recovering` | Masuk pemulihan; jangan membuat identitas baru menimpa yang lama |
| `connecting` | Transport terbuka | `handshake` | Mulai jabat tangan sesi; verifikasi sertifikat server wajib |
| `connecting` | Transport gagal dibuka atau timeout | `failed` | Klasifikasikan penyebab; hitung percobaan; jadwalkan atau hentikan sesuai batas |
| `handshake` | Jabat tangan selesai, belum terdaftar | `awaiting-scan` atau `awaiting-code` | Pilih sesuai mode yang diminta pemanggil; terbitkan tantangan |
| `handshake` | Jabat tangan selesai, sesi lama diakui | `registered` | Simpan creds terkonfirmasi secara atomik |
| `handshake` | Verifikasi sertifikat atau dekripsi gagal | `failed` | Error terstruktur; jangan melanjutkan ke tantangan |
| `awaiting-scan` | Tantangan baru diterbitkan server | `awaiting-scan` | Ganti tantangan lama; perbarui waktu kedaluwarsa; umumkan tantangan baru |
| `awaiting-scan` | Tantangan dipindai | `validating` | Bekukan tantangan; jangan terbitkan tantangan baru |
| `awaiting-scan` | Tantangan kedaluwarsa | `awaiting-scan` atau `failed` | Terbitkan ulang selama batas percobaan belum tercapai; selain itu ke `failed` |
| `awaiting-code` | Kode diterbitkan | `awaiting-code` | Catat waktu terbit dan kedaluwarsa; umumkan kode satu kali |
| `awaiting-code` | Kode dimasukkan di perangkat utama | `validating` | Bekukan kode; jangan terbitkan kode baru |
| `awaiting-code` | Kode kedaluwarsa atau ditolak formatnya | `awaiting-code` atau `failed` | Terbitkan ulang selama batas belum tercapai; selain itu ke `failed` |
| `validating` | Server menerima pendaftaran | `registered` | Tulis creds lengkap secara atomik dari snapshot kerja; baru umumkan keberhasilan sesudah tulis berhasil |
| `validating` | Server menolak pendaftaran | `failed` | Simpan penyebab penolakan; identitas parsial tidak boleh terpromosi menjadi terdaftar |
| `validating` | Koneksi putus sebelum keputusan | `recovering` | Pertahankan penanda validasi; saat menyambung ulang, tanyakan status sebelum mengulang pairing dari awal |
| `failed` | Percobaan ulang terjadwal atau diminta, batas belum tercapai | `recovering` | Muat snapshot terakhir yang sah; bersihkan hanya material sementara |
| `failed` | Batas percobaan tercapai | `failed` | Tetap di `failed` sampai jendela percobaan bergeser atau pemanggil meminta reset eksplisit; keadaan ini bukan latch permanen antarproses |
| `recovering` | Snapshot sah dan sesi dapat dilanjutkan | `connecting` | Lanjutkan dari tahap yang tercatat, bukan dari nol bila tidak perlu |
| `recovering` | Snapshot tidak sah atau creds rusak tak terpulihkan | `idle` | Arsipkan snapshot rusak untuk diagnosis; mulai bersih hanya dengan persetujuan pemanggil atau kebijakan eksplisit |
| `registered` | Pemanggil menutup sesi | `closed` | Kuras pipa sesuai spesifikasi pipa kirim-terima; creds tetap tersimpan |
| `registered` | Server menyatakan perangkat dicabut atau sesi tidak sah | `failed` | Tandai penyebab sebagai pencabutan; jangan hapus identitas di tempat |
| Keadaan mana pun kecuali `closed` | Pemanggil membatalkan | `closed` | Batalkan timer dan tantangan aktif; tulis keadaan akhir secara atomik |

## 6. Kegagalan per transisi dan jalur pemulihan

| Transisi rawan | Kelas kegagalan | Pemulihan yang ditetapkan |
|---|---|---|
| `idle` → `connecting` | Creds awal tidak lolos validasi bentuk | Tolak sebelum transport dibuka; error terstruktur menyebut field yang salah, tanpa membocorkan nilai kunci |
| `connecting` → `handshake` | Putus jaringan, timeout, header aliran ditolak | Kembali lewat `failed` → `recovering` dengan backoff; penanda upaya dipertahankan |
| `handshake` → tantangan | Sertifikat server tidak valid, bentuk pesan jabat tangan menyimpang, dekripsi gagal | Gagal total untuk upaya ini; tidak ada tantangan yang diterbitkan; penyebab tercatat sebagai kegagalan kriptografi atau protokol |
| Tantangan → `validating` | Tantangan kedaluwarsa di tengah jalan, server mengganti tantangan | Bekukan upaya lama; terbitkan tantangan baru hanya dari keadaan tantangan, bukan dari `validating` |
| `validating` → `registered` | Tulis disk gagal sesudah server menerima | Jangan umumkan keberhasilan; pertahankan snapshot kerja di memori; coba tulis ulang berbatas; bila tetap gagal, keadaan kembali ke `recovering` dan proses berikutnya wajib mendamaikan status dengan server sebelum pairing ulang |
| `validating` → `registered` | Proses mati sesudah server menerima tetapi sebelum tulis disk selesai | Saat mulai lagi, creds parsial + penanda validasi membawa proses ke `recovering`; status ditanyakan ke server; pairing ulang penuh adalah pilihan terakhir |
| `registered` → operasional | Satu field creds rusak saat muat ulang | Ke `recovering`; pulihkan field dari snapshot terakhir yang sah bila memungkinkan; selain itu minta pairing ulang secara eksplisit |
| Semua transisi | Pesan server di luar urutan atau duplikat | Abaikan duplikat yang idempoten; pesan yang bertentangan dengan keadaan saat ini menghasilkan error terstruktur dan tidak mengubah keadaan |

## 7. Skema creds dan normalisasi material kunci

### 7.1 Field creds (generik)

| Field | Isi | Catatan bentuk |
|---|---|---|
| Kunci identitas penandatanganan | Pasangan kunci publik/privat identitas perangkat | Privat wajib Buffer tervalidasi sesudah normalisasi |
| Kunci noise statis | Pasangan kunci publik/privat untuk jabat tangan sesi | Sama seperti di atas |
| Kunci ephemeral terakhir | Material sementara jabat tangan | Boleh tidak persisten; bila persisten, ditandai sementara |
| ID registrasi | Nomor registrasi perangkat yang diberikan proses pendaftaran | Bilangan bulat dalam rentang protokol |
| Info `me` | Identitas akun sendiri: ID pengguna, nama tampil bila ada, identitas LID bila sudah diketahui | Tidak boleh hilang oleh rollback; lihat Bagian 8 |
| ADV secret key | Rahasia untuk validasi perangkat pendamping (ADV) | Material kunci; masuk gerbang normalisasi |
| Pasangan akun / account details | Rincian akun hasil validasi pairing | Disimpan apa adanya sebagai data terstruktur tervalidasi |
| Rincian sinkronisasi akun | Penanda status sinkronisasi awal akun | Boleh parsial selama `validating` |
| Platform | Penanda platform perangkat pendamping | String terbatas pada himpunan nilai yang dikenal |
| Penanda terdaftar | Apakah creds ini sudah diakui server | Hanya boleh menjadi benar lewat transisi `validating` → `registered` |
| Versi skema creds | Versi format penyimpanan | Wajib ada untuk migrasi format di masa depan |
| Waktu dibuat / diperbarui | Cap waktu pengelolaan lokal | Bukan fakta protokol |

Field kunci sesi dan kunci aplikasi selain creds disimpan oleh penyimpanan kunci tersendiri, di luar skema ini, tetapi tunduk pada gerbang normalisasi yang sama saat dimuat.

### 7.2 Satu titik normalisasi

- Encoding yang diterima di batas muat: `Buffer`, `Uint8Array`, dan string base64.
- Keluaran gerbang selalu: `Buffer` dengan panjang yang tervalidasi terhadap jenis kunci yang bersangkutan.
- Gerbang menolak: string yang bukan base64 sah, panjang yang tidak sesuai jenis kunci, nilai kosong untuk field wajib, dan tipe lain apa pun.
- Tidak ada jalur lain di seluruh library yang boleh mengonsumsi material kunci mentah. Jalur yang membutuhkan kunci menerima hasil gerbang.
- Validasi bentuk creds (gerbang format) dan normalisasi material adalah langkah yang sama, bukan dua gerbang terpisah yang dapat berbeda pendapat — inilah penutup kelas HB-494.

## 8. Penulisan atomik, snapshot, dan rollback

1. Sebelum setiap transisi yang mengubah creds persisten, pemilik sesi mengambil snapshot creds saat ini ke lokasi snapshot terakhir-yang-sah.
2. Penulisan dilakukan sebagai: tulis ke berkas sementara di volume yang sama → paksa sinkron ke disk → ganti nama secara atomik menimpa tujuan → paksa sinkron direktori bila platform mendukung.
3. Emisi kejadian perubahan creds hanya terjadi sesudah langkah 2 berhasil. Disk tidak pernah tertinggal dari memori.
4. Rollback berarti memulihkan snapshot terakhir-yang-sah secara utuh. Rollback tidak pernah berarti menghapus field satu per satu di tempat — inilah penutup kelas HB-191 faset 2, di mana field identitas `me` pernah hilang oleh rollback hapus-di-tempat.
5. Bila penulisan gagal di tengah, berkas tujuan lama tetap utuh; berkas sementara dibersihkan saat pemulihan berikutnya.
6. Snapshot rusak (tidak lolos validasi saat muat) diarsipkan untuk diagnosis, tidak pernah dipakai sebagai dasar rollback diam-diam.

## 9. Semantik resume sesudah proses mati

| Mati saat keadaan | Perilaku saat proses berikutnya mulai |
|---|---|
| `idle` | Tetap `idle` |
| `connecting` / `handshake` | Ke `recovering`, lalu sambung ulang; tidak ada material yang perlu didamaikan |
| `awaiting-scan` / `awaiting-code` | Tantangan lama dianggap kedaluwarsa; ke `recovering`, lalu terbitkan tantangan baru tanpa membuat identitas baru |
| `validating` | Ke `recovering`; tanyakan status pendaftaran ke server sebelum memutuskan `registered` atau pairing ulang |
| `registered` | Muat dan validasi creds; langsung operasional |
| `failed` | Muat penyebab dan hitungan percobaan; jendela percobaan dihitung dari cap waktu tersimpan, bukan dari awal proses |
| `recovering` | Ulangi pemulihan dari snapshot yang sama; pemulihan harus idempoten |

## 10. Batas percobaan terukur

Angka berikut adalah ketetapan awal Fase 0 dan dapat disetel lewat konfigurasi dalam rentang yang dinyatakan:

- Maksimum percobaan pairing beruntun dalam satu jendela: 5 percobaan per jendela 10 menit per identitas creds.
- Backoff antarpercobaan: eksponensial mulai 2 detik, faktor 2, langit-langit 60 detik, ditambah jitter deterministik yang tercatat di log.
- Tantangan visual diterbitkan ulang maksimum 6 kali dalam satu upaya sebelum upaya dinyatakan gagal.
- Kode pairing diterbitkan ulang maksimum 3 kali dalam satu upaya.
- Sesudah batas tercapai, keadaan `failed` bertahan sampai jendela bergeser atau pemanggil meminta reset eksplisit. Reset eksplisit selalu tersedia lewat API dan selalu tercatat.
- Batas dihitung dari cap waktu persisten, sehingga restart proses tidak mengatur ulang hitungan — tetapi juga tidak memperpanjang hukuman melewati jendela yang ditetapkan. Tidak ada latch permanen, antarproses maupun dalam proses.

## 10A. Penyegaran registrasi pendamping (companion-reg-refresh)

Fakta wire tercatat (HB-721 addendum 11): server dapat memensiunkan rahasia ADV di balik tantangan visual yang sedang tampil dengan stanza `<notification type="companion_reg_refresh">` yang memuat child `companion_reg_refresh` atau `pair-device-rotate-qr`. Klien yang hanya meng-ack stanza itu terus menawarkan tantangan berbasis rahasia yang sudah dipensiunkan — perangkat utama memindai, pengikatan gagal, dan keberhasilan pairing tidak pernah tiba.

Perilaku wajib:

- Stanza tanpa salah satu child tersebut, dan stanza pada sesi yang sudah terdaftar, diabaikan.
- Pada sesi yang belum terdaftar, klien memutar rahasia ADV (32 byte acak baru), menulisnya secara atomik ke creds tersimpan, dan mengumumkan perubahan creds sesudah tulis berhasil (Bagian 8/11).
- Referensi tantangan yang sedang tampil di-render ulang di bawah rahasia baru tanpa mengonsumsi referensi berikutnya, tanpa membelanjakan batas penerbitan ulang Bagian 10, dan tanpa mengubah tenggat rotasi tantangan yang sedang berjalan. Payload tantangan membaca rahasia ADV saat render.
- Kegagalan menulis rotasi mengakhiri upaya secara teramati (error terstruktur), bukan me-render tantangan di bawah rahasia yang tidak tersimpan.

## 10B. Pairing coex/hosted — PARKIR (HB-795 addendum 96)

Fakta donor tercatat (nama permukaan saja): QR pairing hosted membawa awalan `HOSTED_` dan proto CoexAuth; keputusan pairing hosted (`decideHostedPairing`) berujung pada salah satu dari transition / reject_duplicate / pair_hosted_account / pair_e2ee; tipe enkripsi ADV mempunyai nilai HOSTED; permukaan produk coex, persetujuan + riwayat graph, dan iq token SMB (`fb:thrift_iq` dengan nonce + access-token) ada sebagai permukaan bernama.

Yang TIDAK tercatat, sehingga permukaan ini **PARKIR** — tidak ada kode pairing hosted yang ditulis, karena setiap bentuk di bawah ini akan menjadi karangan bila diisi dari nama saja:

- Tata letak field proto CoexAuth (nomor field + semantik).
- Nilai numerik `ADVEncryptionType.HOSTED`.
- Format payload QR sesudah awalan `HOSTED_` (susunan + enkode).
- Tata letak stanza iq token SMB (anak, atribut, urutan).
- Bentuk graph persetujuan + riwayat coex.
- Tabel keputusan masukan `decideHostedPairing` (masukan apa menghasilkan ujung yang mana).

Yang sudah ada di pohon dan tetap berlaku: domain JID hosted (`hosted` / `hosted.lid`) terklasifikasi sebagai kelas PN/LID-nya, dan payload registrasi menyatakan `supportBizHostedMsg`. Begitu bentuk-bentuk di atas tercatat dari donor, permukaan ini dialokasikan mengikuti pola bagian 10A.

## 11. Kejadian yang diumumkan

Mesin keadaan mengumumkan, minimal: perubahan keadaan pairing (keadaan lama, keadaan baru, pemicu), tantangan baru diterbitkan, tantangan kedaluwarsa, kode diterbitkan, pendaftaran diterima, pendaftaran ditolak (penyebab terklasifikasi), pemulihan dimulai dan selesai, batas percobaan tercapai, dan creds berubah (sesudah tulis disk berhasil). Payload kejadian tidak pernah memuat nilai kunci privat atau rahasia ADV.

## Hutang verifikasi

- Susunan lengkap payload klien pada langkah akhir jabat tangan, termasuk field opsional untuk validasi perangkat pendamping, adalah hutang verifikasi Fase 2 terhadap bundle WA Web yang ter-pin.
- Perilaku pasti server saat status `validating` ditanyakan ulang sesudah putus di tengah validasi (apakah server menjawab status, mengulang tantangan, atau menolak) adalah hutang verifikasi Fase 2 dengan uji perangkat sungguhan.
- Nomor field `issuerSerial` pada rincian sertifikat sesi dicatat sebagai hutang verifikasi di dokumen sesi Noise; mesin keadaan ini hanya bergantung pada hasil akhir verifikasi, bukan nomor field tersebut.
