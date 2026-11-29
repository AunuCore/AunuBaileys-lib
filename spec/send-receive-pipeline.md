# Pipa Kirim–Terima Pesan — Library WhatsApp Independen AunuCore v3

Status: Spesifikasi Fase 0 — draf kerja lokal
Tanggal: 27 November 2026

## 1. Tujuan

Dokumen ini mengunci urutan, kunci, dan semantik pipa kirim–terima generasi v3, supaya kelas kegagalan pesan hilang-permanen, pesan tertelan dedup, dan pesan ber-receipt yang dibuang saat penutupan tidak dapat terjadi lagi oleh desain.

## 2. Bukti kelas kegagalan dari lini 2.x

Rujukan hanya memakai nomor catatan internal:

- HB-503: penutupan sesi membuang pesan ber-receipt yang masih berada di buffer.
- HB-2026-1113-223 ke-10: receipt dikirim sebelum commit penyimpanan, sehingga kegagalan di antaranya menghilangkan plaintext secara permanen.
- HB-2026-1113-223 ke-11: kunci dedup tanpa namespace, sehingga tabrakan ID menelan pesan yang sah.
- HB-388 addendum 1: kegagalan unduh riwayat ditelan dan retry terblokir di dalam proses yang sama.
- HB-502: stempel rahasia pesan tidak dipasang oleh jalur relay, hanya oleh jalur generate.
- HB-446 faset 2: sesi yang terpangkas tidak terdeteksi, sehingga pemulihan sesi terlewat.

## 3. Pipa terima — urutan terkunci

Urutan berikut tidak boleh diubah oleh layanan mana pun:

1. **Terima dan dekripsi.** Stanza masuk didekripsi. Kegagalan dekripsi menghasilkan kejadian kegagalan-dekripsi terstruktur; stanza tidak diteruskan sebagai pesan.
2. **Normalisasi identitas.** Pengirim dan participant dinormalisasi ke pasangan PN/LID yang diketahui lapisan identitas. Pesan tanpa identitas yang dapat dinormalisasi ditahan sebagai error terstruktur, bukan diteruskan mentah.
3. **Dedup.** Kunci dedup (Bagian 5) diperiksa. Duplikat yang sudah ter-commit diakui sebagai duplikat dan tidak diproses ulang.
4. **Commit.** Pesan disimpan ke store (upsert) dan, bila store persisten, penulisan selesai. Inilah titik tanpa-kembali pipa terima.
5. **Receipt.** Receipt hanya boleh dikirim sesudah commit berhasil. Receipt tidak pernah mendahului commit, dalam keadaan apa pun, termasuk jalur cepat, jalur retry, dan jalur pemulihan.
6. **Umumkan.** Kejadian pesan-baru diumumkan ke pemanggil sesudah commit. Pengumuman boleh sebelum atau sesudah receipt terkirim, tetapi tidak boleh sebelum commit.

Invarian: bila proses mati di antara dekripsi dan commit, pesan belum ber-receipt, sehingga pengirim atau server dapat mengirim ulang. Bila proses mati sesudah commit tetapi sebelum receipt, pesan sudah aman di store dan pengiriman ulang akan tertahan dedup sesudah commit ditemukan.

## 4. Semantik flush saat penutupan sesi

- Penutupan sesi (`end()` / `dispose()`) wajib menguras buffer kejadian: setiap pesan yang sudah ter-commit dan belum diumumkan diumumkan atau dipersist sebagai belum-terumumkan, sesuai kontrak store.
- Pesan yang sudah ber-receipt tidak boleh dibuang diam-diam. Pembuangan apa pun — misalnya karena pemanggil menutup paksa melewati batas waktu kuras — tercatat sebagai kejadian teramati dengan jumlah, rentang ID, dan alasan.
- Flush mempunyai batas waktu terukur (ketetapan awal: 5 detik, dapat disetel dalam rentang 0–30 detik). Lewat batas itu, sisa buffer dipersist ke antrean dead-letter lokal bila store mendukung, atau dilaporkan hilang secara eksplisit. Diam bukan pilihan.
- `end()` idempoten: panggilan kedua dan seterusnya tidak mengubah keadaan dan tidak membuang apa pun.

## 5. Kunci dedup ber-namespace

Kunci dedup pesan adalah gabungan, dalam urutan tetap:

`chat | pengirim-atau-participant | arah | id-pesan`

- `chat`: ID chat ternormalisasi.
- `pengirim-atau-participant`: untuk pesan grup memakai participant pengirim; untuk pesan langsung memakai pengirim. Identitas dinormalisasi PN/LID: bila pasangan PN↔LID diketahui, kedua bentuk memetakan ke kunci kanonik yang sama; bila belum diketahui, kunci memakai bentuk yang diterima dan dicatat sebagai belum-terpetakan untuk didamaikan saat pemetaan tiba.
- `arah`: masuk atau keluar (pesan sendiri dari perangkat lain termasuk arah tersendiri yang dibedakan oleh penanda dari-saya pada kunci pesan).
- `id-pesan`: ID pesan apa adanya sesudah validasi bentuk string.

Tidak ada dedup berbasis ID saja. Tidak ada dedup berbasis chat+ID saja. Retensi kunci dedup dibatasi oleh anggaran sumber daya (lihat dokumen anggaran sumber daya): ketetapan awal 10.000 kunci per sesi dengan eviksi tertua-ter-commit lebih dulu.

## 6. Pipa kirim dan kunci per-chat

1. Kirim per chat diserialkan oleh kunci per-chat. Tidak ada transaksi global yang menahan konstruksi stanza untuk semua chat.
2. Setiap kunci per-chat mempunyai batas waktu pegang (ketetapan awal: 30 detik) dan watchdog: kunci yang melewati batas waktu dibatalkan, operasi yang memegangnya menerima error terstruktur timeout-kunci, dan kejadian watchdog teramati diterbitkan.
3. Watchdog tidak membunuh proses dan tidak menebak hasil: operasi yang dibatalkan masuk jalur retry atau dead-letter sesuai klasifikasinya.
4. Konstruksi konten memakai satu fungsi pembangunan bersama untuk generate dan relay (Bagian 8).
5. Sesudah stanza terkirim, pesan keluar di-commit ke store dengan kunci dedup arah-keluar sebelum receipt pengiriman ditunggu.

## 7. Retry berbatas dan dead-letter teramati

- Setiap operasi kirim, relay, unduh media, dan unduh riwayat mempunyai anggaran retry sendiri: ketetapan awal maksimum 5 percobaan dengan backoff eksponensial 1 detik × faktor 2, langit-langit 30 detik, jitter tercatat.
- Kegagalan diklasifikasikan: sementara (jaringan, timeout, server sibuk) boleh retry; permanen (bentuk konten ditolak, identitas tidak sah, sesi terpangkas) tidak di-retry membabi buta.
- Sesi terpangkas terdeteksi secara aktif (penutup HB-446 faset 2): kegagalan dekripsi beruntun dengan pola pemangkasan memicu pembangunan ulang sesi lewat jalur pemulihan sesi, bukan retry pesan satu per satu tanpa batas.
- Sesudah anggaran habis, operasi masuk dead-letter: antrean teramati yang memuat operasi, alasan akhir, jumlah percobaan, dan cap waktu. Dead-letter dapat diperiksa dan dijalankan ulang oleh pemanggil. Tidak ada operasi yang hilang tanpa catatan.
- Kegagalan unduh riwayat dapat di-retry di dalam proses yang sama (penutup HB-388 addendum 1): status kegagalan tidak boleh menandai riwayat sebagai selesai atau memblokir permintaan berikutnya. Permintaan ulang memakai penanda kemajuan terakhir yang ter-commit, sehingga unduhan dilanjutkan, bukan diulang dari nol secara membabi buta.

## 8. Paritas generate dan relay — satu fungsi

- Pembangunan konten, pemasangan node bisnis `<biz>` bila disyaratkan tipe, dan penstempelan `messageSecret` dilakukan oleh satu fungsi pembangunan yang dipakai bersama oleh jalur generate (pesan baru) dan jalur relay (meneruskan pesan yang sudah ada).
- Tidak boleh ada jalur relay yang menyalin protobuf apa adanya tanpa melewati fungsi tersebut. Inilah penutup HB-502.
- `messageSecret` untuk pesan interaktif dan rich dihasilkan dan distempel di titik yang sama, dengan nilai yang konsisten dengan ID dan kunci pesan akhir. Uji paritas wajib membuktikan: untuk konten yang sama, hasil generate dan hasil relay membawa node `<biz>` dan stempel yang setara bentuknya.

## 9. Aturan pengalamatan per tipe pesan

Temuan live 26 November 2026 dikodifikasi sebagai aturan spesifikasi:

- Sebagian tipe konten eksotik tidak ter-render oleh penerima bila dialamatkan ke identitas LID (`@lid`), meskipun server menerima dan menggemakan pesan tersebut. Echo dari server bukan bukti tampil.
- Untuk tipe yang masuk daftar terdampak di katalog konten, pengiriman wajib memakai bentuk PN penerima.
- Untuk tipe yang tidak terdampak, pengalamatan mengikuti mode pengalamatan chat dari lapisan identitas (LID-first bila tersedia).
- Bila bentuk PN penerima tidak diketahui untuk tipe terdampak, pengiriman ditahan dengan error terstruktur yang meminta resolusi identitas, bukan dikirim ke LID dengan harapan tampil. Pengecualian hanya lewat opsi eksplisit pemanggil yang tercatat.
- Daftar tipe terdampak hidup di katalog konten per tipe (kolom peringatan render), bukan di dokumen ini, supaya katalog adalah satu-satunya sumber kebenaran per tipe.

## 10. Receipt, retry receipt, dan pengiriman ulang dari server

- Receipt baca, receipt terima, dan receipt putar mengikuti urutan yang sama: hanya sesudah keadaan yang mereka akui benar-benar ter-commit.
- Permintaan pengiriman ulang placeholder dan permintaan retry dari peer dijawab dari store. Pesan yang tidak ditemukan di store menghasilkan jawaban tidak-ditemukan yang terstruktur, bukan kegagalan senyap.
- Stanza retry yang duplikat tertahan oleh dedup ber-namespace yang sama.

## Hutang verifikasi

- Daftar pasti tipe konten yang terdampak aturan pengalamatan LID/PN selain keluarga interaktif/rich yang sudah terbukti adalah hutang verifikasi Fase 2, diisi per tipe lewat probe perangkat sungguhan dan dicatat di katalog konten.
- Perilaku server atas receipt yang tiba sesudah sesi berganti (apakah ditolak, diterima, atau memicu pengiriman ulang) adalah hutang verifikasi Fase 2.
- Batas waktu pegang kunci per-chat dan batas flush adalah ketetapan awal Fase 0; penyesuaiannya menunggu data soak Fase 1, bukan observasi protokol.
