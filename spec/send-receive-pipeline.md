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

**Pra-cek dedup sebelum dekripsi (HB-621 + HB-627).** Lapisan signal mengonsumsi material kunci sekali-pakai pada dekripsi pertama (one-time pre-key pada pkmsg, message key rantai pada msg, iterasi sender-key pada grup), sehingga pengiriman ulang byte yang sama TIDAK PERNAH bisa didekripsi ulang — mendekripsi dulu berarti setiap redelivery sah menjadi kegagalan dekripsi yang menggerus penghitung eskalasi dan, pada redelivery ketiga, memicu reset atas sesi yang sehat. Karena itu, sebelum dekripsi, id stanza diperiksa terhadap kunci dedup (Bagian 5, semua bentuk alamat yang terhubung): bila id itu sudah ter-commit, dekripsi dilewati seluruhnya, receipt pengiriman dikirim ulang, dan stanza selesai di cabang dedup — tanpa event kegagalan, tanpa strike penghitung. Urutan terkunci di atas tetap berlaku penuh untuk pesan yang genuinely baru.

**Pengecualian terbatas — retry receipt saat kegagalan dekripsi (O-1470-A faset a, keputusan pemilik 29 November 2026).** Bacaan lama bagian ini — kegagalan dekripsi tidak menghasilkan receipt dalam bentuk apa pun — diubah oleh keputusan pemilik tertanggal 29 November 2026, yang mengizinkan faset ini dikerjakan dan tes ter-pin serta bagian ini disesuaikan. Semantik barunya:

- Retry receipt **bukan** receipt terima/baca: ia tidak mengakui apa pun, karena pesan yang bersangkutan tidak pernah ter-commit. Ia adalah *permintaan kirim-ulang* untuk satu pesan yang tidak dapat didekripsi. Larangan "receipt hanya sesudah commit" di langkah 5 tetap berlaku penuh untuk receipt terima, receipt baca, dan receipt putar.
- Retry receipt terbit pada titik ambang: kegagalan dekripsi berurutan dari satu peer 1:1 mencapai ambang eskalasi (ketetapan awal: 3, ambang yang sama dengan kejadian `messages.decrypt-failure-escalation`) — dan pemulihan **dipersenjatai ulang pada setiap kelipatan ambang** (HB-609 addendum 1), sehingga run yang hidup lebih lama dari satu percobaan pemulihan mendapat percobaan berikutnya alih-alih macet permanen. **Pengecualian fix1758 (keputusan pemilik 22 Desember 2026, menggantikan penguncian "di bawah ambang tidak ada receipt"):** verdict divergensi rantai 1:1 (`signal/mac-failed`, `signal/decrypt-failed` ratchet) di bawah ambang — dan di antara kelipatan ambang — langsung menarik retry receipt ber-bundle tanpa reset, memakai mesin receipt jalur load-phase dengan cap stamp per-pesan yang sama. Alasan: menunggu kegagalan ketiga membuat pesan-pesan awal ter-ack dan hilang senyap, dan penghitung run di memori reset tiap restart sehingga ambang bisa tidak pernah tercapai (kasus produksi 22 Desember 2026: DM hilang sementara pesan saluran plaintext masuk). Reset sesi tetap hanya pada titik ambang (atau kegagalan corrupt pada kegagalan pertama). Verdict validasi murni/malformed dan jalur grup di bawah ambang tetap tidak menghasilkan receipt, dan jalur kegagalan yang tidak masuk penghitung eskalasi — stanza bot-only, stanza tanpa node enkripsi, distribusi plaintext yang ditolak — tetap tidak menghasilkan receipt apa pun.
- Urutan pada titik ambang terkunci: kejadian kegagalan dan eskalasi terbit, lalu **bundle pemulihan dibangun lebih dulu** dari material kunci kita sendiri, sesudah itu sesi peer dibangun ulang lewat primitif `resetPeer` (sesi 1:1 dan pin identitas peer dibuang; kontak berikutnya berjalan trust-on-first-use), dan hanya sesudah reset berhasil retry receipt untuk pesan yang melewati ambang diterbitkan. Bila reset gagal, retry receipt **tidak** diterbitkan — meminta kirim-ulang yang belum dapat diterima di bawah sesi yang belum terbangun ulang hanya membakar kirim-ulang milik peer — dan kegagalan reset terbit sebagai kejadian teramati `messages.session-reset-failed`.
- Retry receipt pada titik ambang membawa material sesi segar milik kita (HB-609): anak `<retry>` (count = hitungan retry per-pesan: naik 1 per receipt untuk id pesan yang sama, dibatasi 5, receipt jalur load-phase ikut menghitung — HB-609 addendum 69; semantik donor tercatat untuk sisi jawab: snapshot base-key pada count==2, bandingkan pada count>2), anak `<registration>` berisi registration id kita, dan anak `<keys>` berisi satu one-time pre-key segar, signed pre-key kita (id + kunci publik + tanda tangan), dan kunci identitas kita — semuanya dibangun dari bundle pre-key kita sendiri (`ownPreKeyBundle`) dan di-guard bentuknya sebelum distempel; `<device-identity>` distempel hanya bila creds membawa blob device identity akun. Material inilah yang membuat klaim "kirim-ulang sebagai pre-key message" benar: peer membangun sesi BARU dari bundle itu lalu mengirim ulang sebagai pesan pre-key. Receipt BARE (tanpa material) tidak dapat memancing sesi baru — peer yang konform mengirim ulang di bawah sesinya yang sudah ada (msg-type), dan sesi satu-satunya yang bisa mendekripsinya baru saja dihapus reset, sehingga percakapan macet permanen. Karena itu bundle dibangun **sebelum** reset (HB-609 addendum 1): bundle berasal dari material kunci kita sendiri dan tidak bergantung pada sesi peer, jadi membangunnya lebih dulu tidak berbiaya — dan bila bundle tidak dapat dibangun, percobaan pemulihan **dibatalkan seluruhnya**: reset tidak dilakukan (sesi yang masih ada adalah satu-satunya yang masih bisa mendekripsi kirim-ulang peer), receipt tidak diterbitkan, dan kegagalan bundle terbit sebagai `messages.session-reset-failed` dengan kode `messages/recovery-bundle-unavailable` — tidak pernah sebagai throw keluar dari jalur terima. Run yang sama mendapat percobaan baru pada kelipatan ambang berikutnya.
- Pesan-pesan awal dalam satu run kegagalan divergensi rantai 1:1 (sebelum ambang) kini diberi retry receipt ber-bundle satu per satu (fix1758, keputusan pemilik 22 Desember 2026): bacaan lama — mereka tercakup invarian di atas karena tanpa receipt terima pengirim/server dapat mengirim ulang — terbukti tidak berlaku di jalur ini, karena stanza yang gagal dekripsi tetap di-ack sehingga server memensiunkannya dan tanpa retry receipt pengirim tidak pernah diminta kirim ulang. Peer membangun sesi baru dari bundle receipt itu dan mengirim ulang sebagai pesan pre-key; cap stamp per-pesan (5) membatasi loop kirim-ulang untuk satu id.
- Jalur grup dikecualikan dari pemulihan ini: `resetPeer` menurut kontraknya mempertahankan state sender-key grup, sehingga tidak dapat membangun ulang yang gagal pada kegagalan grup. Run kegagalan grup berhenti di kejadian eskalasi; pembangunan ulangnya tetap langkah host.
- **Pemulihan sesi-absent bentuk-alternat (produksi 27 Desember 2026).** Verdict 1:1 `signal/no-session` pada stanza ratchet (`msg`) yang slot kanonis DAN slot bentuk-alternat yang diklaim stanza (`participant_alt`/`participant_pn`/`participant_lid`/`sender_pn`/`sender_lid`/`participant`) sama-sama terbukti tidak bersesi tidak pernah pulih dari receipt jalur load-phase biasa: receipt itu dialamatkan ke bentuk chat mentah (LID ber-device) dan di produksi tidak pernah memancing kirim-ulang pre-key, sementara tidak ada yang membangun sesi atau mempelajari link LID–PN, sehingga setiap pesan berikutnya mengulang verdict yang sama. Pemulihannya, berurutan: fetch bundle bentuk yang diklaim lewat iq encrypt jalur kirim yang sudah ada (TTL kegagalan yang sama), bangun sesi slot klaim dari bundle itu **tanpa reset pin apa pun** (penolakan `signal/identity-changed` membatalkan pembangunan — pin yang berdiri tidak pernah diserahkan kepada klaim stanza, berbeda dari pemulihan reinstall bundle server di jalur kirim), pelajari link lewat `linkAltClaim` hanya sesudah bundle benar-benar terbangun (tidak pernah menggeser mapping yang berdiri, diumumkan hanya bila diterima), lalu alamatkan retry receipt ber-bundle ke bentuk akun yang diklaim. Fetch/pembangunan yang gagal tetap mengirim receipt itu, tanpa mempelajari link. Karena stanza yang memicunya, percobaan dibatasi: satu percobaan per pasangan pengirim/klaim per cooldown 5 menit, plafon global 16 percobaan per menit, dedup in-flight, peta pasangan berbatas; percobaan yang ditekan batas kembali ke receipt load-phase biasa ke bentuk chat mentah. Jalur grup/broadcast, verdict selain `signal/no-session`, dan stanza pre-key tidak masuk pemulihan ini. Pembelajaran link pasca-dekripsi membaca semua ejaan klaim yang sama (sebelumnya hanya `participant_alt`), sehingga kirim-ulang pre-key yang sembuh juga mengikat link untuk pesan berikutnya.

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
2. Setiap kunci per-chat mempunyai batas waktu pegang (ketetapan awal: 30 detik) dan watchdog: kunci yang melewati batas waktu dibatalkan, operasi yang memegangnya menerima error terstruktur timeout-kunci, dan kejadian watchdog teramati diterbitkan. Pemanggil yang ditolak pada batas pegang tidak membatalkan kirimannya: kunci tetap dipegang sampai kiriman itu settle, dan settle yang terlambat tetap commit atau masuk dead-letter secara teramati (faset HB-562). Satu-satunya pengecualian adalah **batas abandon** (observasi K5 run-1520): kiriman yang belum juga settle sesudah 10× batas pegang sejak akuisisi dianggap ditinggalkan — kuncinya dilepas dan kejadian `messages.lock-abandoned` diterbitkan, supaya transport yang menggantung tanpa pernah menutup tidak mengunci chat itu selamanya. Kiriman yang ditinggalkan tidak dibatalkan: bila ia akhirnya settle, commit/dead-letter-nya tetap berlaku dan pelepasan kuncinya menjadi no-op.
3. Watchdog tidak membunuh proses dan tidak menebak hasil: operasi yang dibatalkan masuk jalur retry atau dead-letter sesuai klasifikasinya.
4. Konstruksi konten memakai satu fungsi pembangunan bersama untuk generate dan relay (Bagian 8).
5. Sesudah stanza terkirim, pesan keluar di-commit ke store dengan kunci dedup arah-keluar sebelum receipt pengiriman ditunggu.

## 7. Retry berbatas dan dead-letter teramati

- Setiap operasi kirim, relay, unduh media, dan unduh riwayat mempunyai anggaran retry sendiri: ketetapan awal maksimum 5 percobaan dengan backoff eksponensial 1 detik × faktor 2, langit-langit 30 detik, jitter tercatat.
- Kegagalan diklasifikasikan: sementara (jaringan, timeout, server sibuk) boleh retry; permanen (bentuk konten ditolak, identitas tidak sah, sesi terpangkas) tidak di-retry membabi buta.
- Sesi terpangkas terdeteksi secara aktif (penutup HB-446 faset 2): kegagalan dekripsi beruntun dengan pola pemangkasan memicu pembangunan ulang sesi lewat jalur pemulihan sesi, bukan retry pesan satu per satu tanpa batas. Penghitung kegagalan dekripsi beruntun dikunci per (chat, pengirim) — per kanal sesi (HB-630): sesi ratchet 1:1 dan rantai sender-key grup milik pengirim yang sama adalah sesi independen, sehingga kegagalan pada satu kanal tidak boleh menggerus arming pemulihan kanal lain maupun memicu reset prematur di kanal lain; keberhasilan dekripsi mereset penghitung kanal itu saja. Untuk chat 1:1 pembangunan ulang itu kini dilakukan di dalam pipa pada titik ambang eskalasi (O-1470-A faset a, keputusan pemilik 29 November 2026): primitif `resetPeer` membuang sesi basi dan pin identitas peer, lalu satu retry receipt meminta peer mengirim ulang pesan yang melewati ambang — lihat Bagian 3 untuk urutan terkuncinya dan perlakuan kegagalan reset. Untuk jalur grup, kejadian eskalasi tetap menjadi permukaan pemulihan ke host, karena primitif reset mempertahankan state sender-key grup menurut kontraknya.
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
- Retry receipt yang *kita terbitkan* saat kegagalan dekripsi (Bagian 3, O-1470-A faset a) memakai bentuk yang sama dengan yang kita terima dan jawab di sini: stanza `receipt` bertipe `retry` dengan id pesan yang tidak dapat didekripsi, membawa material sesi segar (`<retry>` + `<registration>` + `<keys>`) seperti dirinci di Bagian 3. Ia adalah permintaan kirim-ulang, bukan pengakuan penerimaan, sehingga tidak tunduk pada aturan commit di atas — dan tidak ada receipt jenis lain yang boleh diterbitkan untuk pesan yang tidak ter-commit.
- Permintaan pengiriman ulang placeholder dan permintaan retry dari peer dijawab dari store. Bila receipt retry dari peer membawa bundle sesi (`<registration>` + `<keys>`), bundle itu di-inject lewat `processPeerBundle` sebelum kirim-ulang, sehingga kirim-ulang keluar sebagai pesan pre-key di bawah sesi segar (HB-614); bundle yang cacat bentuk diabaikan dan jalur lama berjalan. Bila kita tidak punya sesi untuk peer itu dan receipt tidak membawa bundle yang dapat dipakai, kirim-ulang TIDAK dicoba: cap retry tidak dibakar, tidak ada dead-letter, pesan tetap tersimpan dan dapat dikirim ulang, dan keadaan itu terbit sebagai kejadian teramati `messages.retry-unresolvable`. Pesan yang tidak ditemukan di store menghasilkan jawaban tidak-ditemukan yang terstruktur, bukan kegagalan senyap.
- Receipt bertipe `mediaretry` tidak dijawab dengan kirim-ulang di sini: ia diterbitkan ke host sebagai kejadian `messages.media-update` dengan payload hasil parse anak `<rmr>`-nya (HB-623). API re-upload media adalah keputusan desain lanjutan, belum dibangun.
- Stanza retry yang duplikat tertahan oleh dedup ber-namespace yang sama.

## Hutang verifikasi

- Daftar pasti tipe konten yang terdampak aturan pengalamatan LID/PN selain keluarga interaktif/rich yang sudah terbukti adalah hutang verifikasi Fase 2, diisi per tipe lewat probe perangkat sungguhan dan dicatat di katalog konten.
- Perilaku server atas receipt yang tiba sesudah sesi berganti (apakah ditolak, diterima, atau memicu pengiriman ulang) adalah hutang verifikasi Fase 2.
- Batas waktu pegang kunci per-chat dan batas flush adalah ketetapan awal Fase 0; penyesuaiannya menunggu data soak Fase 1, bukan observasi protokol.
