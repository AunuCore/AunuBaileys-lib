# Anggaran Sumber Daya dan Konvensi Lifecycle — Library WhatsApp Independen AunuCore v3

Status: Spesifikasi Fase 0 — draf kerja lokal
Tanggal: 27 November 2026

## 1. Tujuan

Dokumen ini menetapkan anggaran sumber daya per subsistem generasi v3: setiap koleksi mempunyai batas, kebijakan eviksi, pemilik, dan jalur pembuangan. Tidak ada koleksi tanpa pemilik. Tidak ada pertumbuhan tanpa batas sebagai perilaku bawaan.

## 2. Bukti kelas kegagalan dari lini 2.x

Rujukan hanya memakai nomor catatan internal:

- HB-506: himpunan langganan presence tumbuh tanpa batas saat langganan massal dipakai.
- HB-511: cache media pada host tumbuh tanpa kebijakan yang cukup.
- Kelas pendamping yang tercatat pada persiapan: antrean retry dan peta sesi pada manajer retry, buffer kejadian yang menahan pesan, serta listener yang tidak dilepas saat sesi ditutup.

## 3. Konvensi lifecycle umum

1. **Siapa membuat, membuang.** Komponen yang membuat listener, timer, antrean, atau cache adalah pemiliknya dan satu-satunya pihak yang membuangnya.
2. **`end()` / `dispose()` mengembalikan nol.** Sesudah penutupan selesai, komponen mempunyai nol listener terdaftar pada bus, nol timer aktif, nol langganan transport, dan nol pekerjaan latar yang masih dijadwalkan. Keadaan ini dapat diuji secara otomatis.
3. **Idempoten.** `end()` / `dispose()` boleh dipanggil berkali-kali; panggilan sesudah yang pertama tidak berpengaruh dan tidak melempar.
4. **Tidak ada promise yatim.** Setiap pekerjaan async yang dimulai komponen dilacak sampai selesai, dibatalkan, atau diserahkan secara eksplisit sebelum dispose selesai.
5. **Dispose tidak membuang data persisten tanpa perintah.** Yang dibuang adalah sumber daya proses: listener, timer, cache memori, dan antrean yang belum ter-commit. Data yang sudah ter-commit di store tetap milik store.
6. **Setiap koleksi baru wajib mendaftar di tabel anggaran dokumen ini** pada perubahan yang sama yang memperkenalkannya: nama, batas, eviksi, pemilik, jalur dispose. Koleksi tanpa entri anggaran adalah cacat tinjauan.

## 4. Tabel anggaran per subsistem

Angka adalah ketetapan awal Fase 0; penyesuaian memerlukan catatan alasan dan pembaruan dokumen ini.

| Subsistem | Koleksi | Batas | Kebijakan eviksi | Pemilik | Jalur dispose |
|---|---|---|---|---|---|
| Transport | Antrean frame keluar saat terputus | 1.000 frame atau 16 MiB, mana lebih dulu | Tolak pengiriman baru dengan error terstruktur saat penuh; frame tertua yang belum ter-commit dilaporkan ke dead-letter pipa | Pemilik koneksi transport | Kuras berbatas waktu saat `end()`, sisanya dilaporkan teramati |
| Transport | Timer keepalive dan reconnect | Tepat 2 timer per koneksi | Tidak berlaku — timer tunggal per fungsi | Pemilik koneksi transport | Kedua timer dibatalkan pada `dispose()` |
| Codec | Hasil inflate dekompresi | 128 MiB per frame (guard decoder) | Frame ditolak utuh; tidak ada hasil parsial yang disimpan | Pemilik sesi codec per koneksi | Tidak persisten; buffer dilepas sesudah frame diproses |
| Codec | Kedalaman node ter-decode | 512 tingkat per node | Node ditolak utuh saat melewati batas | Pemilik sesi codec per koneksi | Tidak persisten |
| Sesi | Peta sesi enkripsi per peer | 2.000 entri per sesi klien | Eviksi sesi paling lama tidak dipakai, kecuali sesi dengan pekerjaan aktif | Pemilik penyimpanan sesi | Diserahkan ke store saat `end()`; cache memori dikosongkan |
| Sesi | Antrean pre-key dan penanda pemakaian | Sesuai kuota protokol yang tercatat di store | Pengisian ulang terjadwal; bukan eviksi diam-diam | Pemilik penyimpanan kunci | Dipersist; timer pengisian ulang dibatalkan |
| Bus kejadian | Buffer kejadian belum terkonsumsi | 5.000 kejadian atau batas flush pipa, mana lebih dulu | Terapkan tekanan-balik ke produsen; pesan ter-commit tidak dibuang diam-diam (lihat dokumen pipa) | Pemilik bus per klien | Flush berbatas waktu, sisa dilaporkan teramati |
| Bus kejadian | Langganan listener | Tanpa batas jumlah, tetapi setiap langganan ber-pemilik bernama | Langganan tanpa pemilik ditolak saat pendaftaran | Setiap komponen pendaftar | Pemilik mencabut langganannya sendiri pada dispose |
| Store | Riwayat pesan dalam memori (store bawaan memori) | 10.000 pesan per chat, 200.000 total, dapat disetel | Eviksi pesan tertua per chat; pesan yang ditandai dipertahankan pemanggil dikecualikan sampai batas total keras | Pemilik store | Store memori dikosongkan; store persisten tidak dihapus |
| Store | Peta chat dan kontak | 50.000 entri gabungan | Eviksi paling lama tidak dipakai | Pemilik store | Sama seperti di atas |
| Cache media | Cache unduhan/unggahan media dan info host media | 256 MiB total dan TTL 6 jam per entri (penutup HB-511) | Eviksi paling lama tidak dipakai saat melewati ukuran; entri kedaluwarsa dibuang saat dibaca | Pemilik layanan media | Cache dikosongkan; berkas sementara dihapus |
| Cache media | Thumbnail dan hasil pratinjau tautan | 64 MiB dan TTL 24 jam | Paling lama tidak dipakai | Pemilik layanan media | Dikosongkan |
| Antrean retry | Antrean retry kirim/relay/unduh | 1.000 operasi per klien | Operasi melewati anggaran percobaan pindah ke dead-letter, bukan dibuang | Pemilik pipa kirim | Operasi tersisa dipersist ke dead-letter atau dilaporkan |
| Antrean retry | Dead-letter | 500 operasi per klien, dapat disetel | Eviksi tertua hanya sesudah tercatat ke log terstruktur; pemanggil dapat memeriksa dan menjalankan ulang | Pemilik pipa kirim | Tidak dibuang oleh `end()`; hanya oleh perintah eksplisit |
| Tracker presence | Himpunan langganan presence dan peta status terakhir | 10.000 identitas berlangganan (penutup HB-506) | Langganan massal memakai jendela bergulir: identitas melewati batas dieviksi paling lama tidak diperbarui, dan eviksi teramati sebagai kejadian | Pemilik tracker presence | Semua langganan dicabut, timer pembaruan dibatalkan |
| Tracker presence | Riwayat perubahan presence | 1.000 kejadian terakhir | Cincin tetap; tertua tertimpa | Pemilik tracker presence | Dikosongkan |
| Identitas | Cache pemetaan LID↔PN | 100.000 pasangan, dipersist ke store | Paling lama tidak dipakai; pemetaan persisten tidak hilang oleh eviksi cache | Pemilik lapisan identitas | Cache dikosongkan; pemetaan persisten tetap |
| Dedup | Kunci dedup pesan | 10.000 kunci per sesi (lihat dokumen pipa) | Tertua-ter-commit dieviksi lebih dulu | Pemilik pipa terima | Dikosongkan sesudah flush |
| Perekam sesi (BlackBox) | Rekaman stanza dalam memori sebelum ditulis | 2.000 stanza atau 32 MiB | Tulis bergulir ke tujuan rekaman; bila tujuan tidak tersedia, rekaman berhenti dengan kejadian teramati, bukan menahan memori | Pemilik perekam | Flush akhir berbatas waktu saat `end()` |
| Pemanasan sesi (Prewarm) | Pekerjaan pemanasan terjadwal | 1 pekerjaan aktif per klien | Pekerjaan baru menggantikan yang belum jalan; tidak menumpuk | Pemilik pemanasan | Timer dibatalkan, pekerjaan batal teramati |

## 5. Aturan timer dan listener

- Setiap timer dibuat lewat pembuat milik komponen, yang mencatat jumlah timer aktif. Angka ini dapat dibaca untuk uji kebersihan.
- Listener pada objek yang hidup lebih lama dari komponen (transport, bus, store bersama) wajib dicabut oleh pemiliknya; mengandalkan pengumpulan sampah bukan jalur dispose.
- Komponen anak dibuang sebelum komponen induk selesai dispose. Urutan dispose adalah kebalikan urutan pembuatan.
- Kegagalan satu komponen saat dispose tidak menghentikan dispose komponen lain; semua kegagalan dikumpulkan dan dilaporkan sebagai satu error terstruktur di akhir.

## 6. Ambang uji soak dan gerbang kebocoran

Gerbang Fase 0 menetapkan ambang berikut untuk harness uji soak terhadap server tiruan milik sendiri:

1. **Siklus sambung-putus:** 200 siklus connect → operasional → `end()` pada satu proses. Sesudah setiap siklus ke-10 dan di akhir: jumlah listener bus = 0, jumlah timer aktif = 0, jumlah langganan transport = 0.
2. **Pertumbuhan heap:** sesudah pemanasan 20 siklus, pertumbuhan heap tertahan (retained) antara siklus ke-50 dan ke-200 tidak melebihi 5 MiB atau 5% dari heap sesudah pemanasan, mana yang lebih besar.
3. **Volume pesan:** 10.000 pesan masuk dan 10.000 pesan keluar campuran teks dan media kecil; semua koleksi pada Tabel Bagian 4 tidak melewati batasnya pada titik pemeriksaan mana pun, dan eviksi yang terjadi tercatat teramati.
4. **Langganan massal presence:** langganan 25.000 identitas tidak menumbuhkan himpunan langganan melewati batas 10.000, dan proses tetap responsif (pemeriksaan kesehatan bus lolos).
5. **Retry badai:** 1.000 operasi gagal permanen berakhir seluruhnya di dead-letter atau selesai; antrean retry kembali ke 0.
6. **Idempotensi penutupan:** `end()` dipanggil 3 kali beruntun pada sesi aktif dan pada sesi yang belum pernah tersambung; tidak ada error, tidak ada listener/timer tersisa.

Ambang angka heap adalah ketetapan awal dan ditinjau sesudah data Fase 1 tersedia; ambang nol-listener dan nol-timer tidak dapat ditawar.

## Hutang verifikasi

- Angka batas per koleksi adalah ketetapan rekayasa Fase 0, bukan fakta protokol; kalibrasi ulang berbasis data soak Fase 1 adalah pekerjaan terjadwal, bukan hutang protokol.
- Perilaku server terhadap langganan presence dalam jumlah sangat besar (apakah server sendiri membatasi atau memutus) adalah hutang verifikasi Fase 2; batas klien pada dokumen ini berlaku terlepas dari hasilnya.
