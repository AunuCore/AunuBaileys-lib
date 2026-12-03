# Fragmen Katalog Fase 2 — Set Runtime (D-1487-D..K)

Fragmen ini adalah entri katalog untuk delta D-1487-D sampai D-1487-K
sesuai aturan Fase 2: entri + vektor ditulis SEBELUM implementasi, dan
koordinator menggabungkannya ke `spec/content-catalog.md`. Jangan
mengedit content-catalog.md dari fragmen ini.

## Kejujuran bentuk (wajib dibaca sebelum memakai entri ini)

Fakta tercatat untuk kedelapan delta ini hanyalah deskripsi permukaan
di dokumen recon farm (notes farm-npm-tail, bersumber readme paket
yang di-screen): nama fungsi/kelas, opsi dan bawaan angkanya, dan
semantik perilaku tingkat permukaan. Bentuk wire persis untuk
permukaan-permukaan BARU (field kuis pada proto poll, stanza vote
newsletter, stanza reaksi stiker, unduhan view-once) **tidak tercatat**
di pohon ini — tidak ada nomor field, nama atribut, atau tata letak
node yang terverifikasi untuk hal-hal itu.

Karena itu, mengikuti preseden fragmen p2-scheduled.md:

- Setiap modul membangun **permukaan lokal tervalidasi** di atas port
  yang pohon ini sudah punya (bus client, `MessagesService.send`,
  `PollManager`, `MediaService.downloadMedia`, pola port provider
  seperti `BanChecker`).
- Bagian yang bentuk wire-nya tidak tercatat ditandai **PARTIAL /
  DEFERRED** per kelas, jujur per item — bukan dikarang.
- Vektor emas di fragmen ini adalah hex nyata dari encoder pohon
  sendiri atas masukan uji tetap, atau fixture byte lokal modul.

---

## D-1487-D — Manajer reconnect (permukaan lokal)

| Kolom | Isi |
|---|---|
| Nama bentuk | reconnect manager (local) |
| Kunci konten publik | (bukan kunci konten) — fungsi `createReconnectManager` di `src/services/reconnect-manager.ts` |
| Bentuk proto | Tidak ada. Manajer hidup di atas port soket lokal modul: `{ events.on('close' \| 'connection'), connect(), end?() }` — bentuk port ini kontrak pohon sendiri, dipenuhi oleh `Client` pohon maupun soket uji |
| Aturan generate | Opsi tercatat: `connect({ version })` pabrik soket, `onSocket(sock)` kait per soket baru, `versionProvider()` pemasok versi opsional, `onGiveUp(code)` kait berhenti. Backoff tercatat: 1 dtk, 2 dtk, 4 dtk, … plafon 30 dtk (dihitung dengan `backoffDelay` pohon: basis 1000, faktor 2, cap 30000). Sesi logged-out TIDAK pernah di-reconnect: predikat `isLoggedOutClose` adalah port pemanggil karena kode logout tidak tercatat di pohon; tanpa predikat, setiap close tak terduga di-reconnect. Tidak pernah dua soket sekaligus: `start()` saat sudah berjalan ditolak `runtime/reconnect-already-started`; percobaan tumpang tindih selama satu siklus connect sedang berjalan digabung ke siklus yang sama |
| Syarat relay | Tidak berlaku |
| Syarat kutipan dan sebutan | Tidak berlaku |
| Peringatan render | `dispose()` melepas semua langganan dan membatalkan timer backoff yang menunggu; sesudah dispose tidak ada reconnect lagi. Kegagalan `connect` dihitung sebagai percobaan dan jadwal backoff berlanjut; `maxAttempts` (opsi lokal, tersanitasi) bila terpasang dan terlampaui menghentikan manajer dan memanggil `onGiveUp` dengan kode kegagalan terakhir |
| Aturan pengalamatan | Tidak berlaku |
| Status vektor | Terverifikasi oleh uji perilaku di `test/phase2-runtime.test.mjs` (tanpa vektor byte) |

## D-1487-E — Anti-delete (permukaan lokal)

| Kolom | Isi |
|---|---|
| Nama bentuk | anti-delete watcher (local) |
| Kunci konten publik | (bukan kunci konten) — kelas `AntiDeleteWatcher` di `src/services/anti-delete.ts` |
| Bentuk proto | Tidak ada bentuk keluar. Watcher menahan salinan pesan yang terlihat lewat `MessagesService.onContent` (pipa pohon) dan membaca penghapusan dari konten `delete` ter-parse yang sama (kunci target pada `DeleteInput`) |
| Aturan generate | Bawaan tercatat: tahan maks 2.000 pesan, umur maks 6 jam. Keduanya opsi tersanitasi (`maxMessages`, `ttlMs`); koleksi `BoundedMap` per instance dengan TTL — eviksi/ kedaluwarsa senyap menurut kebijakan BoundedMap pohon. Hanya pesan yang terlihat saat watcher berjalan yang dapat dipulihkan — pesan sebelum `start()` tidak ada di store lokal. Handler pemanggil menerima `{ chat, deletedBy, message }`: `message` adalah salinan tertahan atau `undefined` bila tak tertahan (tak dikenal / sudah kedaluwarsa / ter-evict) — handler tetap dipanggil agar penghapusan teramati. `stop()` melepas hook (mengembalikan `onContent` sebelumnya) dan mengosongkan store |
| Syarat relay | Tidak berlaku — meneruskan ulang pesan tertahan adalah keputusan pemanggil lewat handler-nya |
| Syarat kutipan dan sebutan | Salinan tertahan mempertahankan konten apa adanya termasuk contextInfo |
| Peringatan render | Penghapusan pesan sendiri (fromMe) tetap dilaporkan; penyaringan adalah urusan handler |
| Aturan pengalamatan | Kunci store adalah chat + id pesan, mengikuti kunci commit pipa pohon |
| Status vektor | Terverifikasi oleh uji perilaku di `test/phase2-runtime.test.mjs` (tanpa vektor byte) |

## D-1487-F — Reaksi foto / stiker (permukaan lokal)

| Kolom | Isi |
|---|---|
| Nama bentuk | photo / sticker reactions (local) |
| Kunci konten publik | (bukan kunci konten) — kelas `PhotoReactions` + fungsi `isAnimatedWebp` di `src/services/photo-reactions.ts` |
| Bentuk proto | Reaksi dikirim sebagai pesan stiker biasa pohon (`{ sticker: … }` lewat port kirim pemanggil); bentuk stanza "reaksi stiker" khusus TIDAK tercatat = DEFERRED. Deteksi webp animasi adalah pemeriksaan format berkas lokal: header RIFF/WEBP + bendera animasi pada chunk VP8X (bit 0x02) atau kehadiran chunk `ANIM` |
| Aturan generate | Tercatat: maks 30 reaksi berbeda pada satu pesan; setiap stiker berbeda diunggah sekali dan dipakai ulang 6 jam (cache `BoundedMap` per instance, TTL 6 jam, kunci = SHA-256 byte stiker); opsi `{ count, delayMs }` — count tersanitasi 1..30, delayMs tersanitasi 0..60.000. Konversi foto/GIF/video menjadi webp memerlukan konverter eksternal yang tidak tercatat di pohon: tanpa port `convertToSticker` yang diinjeksi, masukan non-webp ditolak `runtime/photo-reaction-conversion-unavailable` (DEFERRED); webp siap pakai tidak butuh konverter |
| Syarat relay | Mengikuti jalur stiker pohon lewat port kirim |
| Syarat kutipan dan sebutan | Tidak berlaku |
| Peringatan render | Jeda antar reaksi ditegakkan lewat port `sleep` terinjeksi (bawaan timer nyata); `dispose()` mengosongkan cache unggahan |
| Aturan pengalamatan | Target adalah kunci pesan (chat + id + participant) yang divalidasi bentuknya |
| Status vektor | Terverifikasi (lokal) — vektor `webp-animated-basic` dan `webp-static-basic` untuk deteksi animasi |

Vektor (fixture byte lokal: header RIFF/WEBP minimal):

```json
{
  "name": "webp-animated-basic",
  "shape": "webp animation detection (local)",
  "bytes": "524946461000000057454250565038580a00000002000000000000000000",
  "notes": "RIFF/WEBP + chunk VP8X dengan bendera animasi 0x02 terpasang: isAnimatedWebp mengembalikan true."
}
```

```json
{
  "name": "webp-static-basic",
  "shape": "webp animation detection (local)",
  "bytes": "524946461000000057454250565038580a00000000000000000000000000",
  "notes": "Fixture sama dengan bendera animasi 0x00: isAnimatedWebp mengembalikan false. Byte bukan RIFF/WEBP ditolak sebagai bukan webp (false, tanpa lempar)."
}
```

### Pemicu ketuk emoji (reaction tap, lokal)

| Kolom | Isi |
|---|---|
| Nama bentuk | reaction tap watcher (local) |
| Kunci konten publik | (bukan kunci konten) — kelas `ReactionTapWatcher` di `src/services/photo-reactions.ts` |
| Bentuk proto | Tidak ada; watcher membaca peristiwa reaksi lewat port sumber terinjeksi `{ onReaction(handler) }` |
| Aturan generate | Tercatat: reaksi yang dicabut diabaikan; reaksi berumur lebih dari 60 detik diabaikan; ketukan di dalam cooldown diabaikan (cooldown per reaktor+pesan, opsi `cooldownMs` tersanitasi); bawaan hanya emoji akun sendiri yang memicu — ditegakkan predikat `allow` port pemanggil (tanpa predikat, semua ditolak: fail-closed, karena "milik sendiri" adalah fakta identitas pemanggil). `stop()` melepas langganan dan mengosongkan peta cooldown (terbatas 1.000 entri) |
| Syarat relay | Tidak berlaku |
| Syarat kutipan dan sebutan | Tidak berlaku |
| Peringatan render | Umur dihitung terhadap jam terinjeksi (`now`) agar dapat diuji |
| Aturan pengalamatan | Tidak berlaku |
| Status vektor | Terverifikasi oleh uji perilaku di `test/phase2-runtime.test.mjs` (tanpa vektor byte) |

## D-1487-G — Poll kuis + pemilih tersembunyi (permukaan lokal)

| Kolom | Isi |
|---|---|
| Nama bentuk | quiz poll descriptor / hidden-voter results (local) |
| Kunci konten publik | (bukan kunci konten) — fungsi `buildQuizPoll` + kelas `QuizPollTracker` di `src/services/quiz-poll.ts` |
| Bentuk proto | Bagian yang terverifikasi pohon: proto `pollCreation` dari encoder pohon (nama + opsi + selectableCount) — lihat vektor di bawah. Field wire untuk jawaban benar / sembunyi-pemilih / tambah-opsi TIDAK tercatat (tidak ada nomor field di pohon) = **DEFERRED**: ketiga fakta itu hidup sebagai metadata deskriptor lokal modul, tidak pernah di-encode ke wire |
| Aturan generate | Masukan tercatat: `{ name, values, correctAnswer?, hideVoter?, canAddOption? }`. `values` wajib 2..opsi maks pohon; `correctAnswer` bila ada wajib salah satu dari `values` (ditolak `runtime/quiz-answer-not-an-option`); deskriptor membawa `pollCreation` siap kirim (selectableCount 1 untuk kuis berjawaban benar), indeks jawaban benar, dan bendera lokal. `QuizPollTracker` membungkus `PollManager`: hasil untuk poll `hideVoter` tidak pernah memuat identitas pemilih (hanya hitungan), hasil poll biasa memuat daftar pemilih; `grade(pollId, voter)` menilai pilihan terakhir pemilih terhadap jawaban benar deskriptor (benar / salah / belum memilih) |
| Syarat relay | Mengikuti pollCreation pohon |
| Syarat kutipan dan sebutan | Mengikuti konten poll pohon |
| Peringatan render | Deskripsi tercatat memperingatkan tipe-tipe baru ini mungkin tidak tampil di aplikasi lama — dicatat, bukan ditegakkan |
| Aturan pengalamatan | Mengikuti mode chat poll pohon |
| Status vektor | Terverifikasi (lokal) — vektor `quiz-poll-creation-basic` (hanya bagian pollCreation pohon) |

Vektor (nama tetap 'Capital of India?', opsi tetap Delhi/Mumbai,
selectableCount 1, dari `buildMessageProto` pohon):

```json
{
  "name": "quiz-poll-creation-basic",
  "shape": "quiz poll creation (pollCreation part)",
  "bytes": "8204ac0112114361706974616c206f6620496e6469613f1a490a0544656c68691240376431353530623834346666353836613630323332313663303632363331303565656430613834396132613166363962623838363261623238386438636461621a4a0a064d756d6261691240396632626136393831653336656130666361366331366634326536343133643738386432613734393962386237663431386335643736663132643139316630322001",
  "notes": "Hex adalah buildMessageProto pohon atas pollCreation yang dibawa deskriptor kuis; membuktikan bagian poll yang terverifikasi round-trip (parse mengembalikan nama/opsi/selectableCount yang sama). Jawaban benar TIDAK ada di byte ini — ia metadata lokal deskriptor."
}
```

## D-1487-H — Vote poll newsletter (permukaan lokal, wire DEFERRED)

| Kolom | Isi |
|---|---|
| Nama bentuk | newsletter poll vote (local) |
| Kunci konten publik | (bukan kunci konten) — kelas `NewsletterVotePoll` di `src/services/newsletter-vote-poll.ts` |
| Bentuk proto | TIDAK tercatat sama sekali: tidak ada query id Mex, data path, atau bentuk stanza vote poll newsletter di pohon. Modul ini TIDAK mengarang satu pun |
| Aturan generate | Permukaan lokal memvalidasi: alamat wajib terklasifikasi newsletter; referensi pesan poll wajib membawa identitas (serverId atau id); pilihan wajib larik nama opsi tidak kosong, tersanitasi. Pengiriman berjalan lewat port `sendVote` terinjeksi pemanggil (kontrak pohon sendiri); tanpa port, vote ditolak `runtime/newsletter-vote-no-transport` — permukaan wire = **DEFERRED** sampai faktanya tercatat. Jawaban port yang bentuknya rusak ditolak `runtime/newsletter-vote-invalid-response`; kegagalan port dibungkus `runtime/newsletter-vote-failed` |
| Syarat relay | Tidak berlaku |
| Syarat kutipan dan sebutan | Tidak berlaku |
| Peringatan render | Hasil lokal `{ jid, serverId?, id?, options, sentAt }` adalah catatan lokal modul, bukan ack server |
| Aturan pengalamatan | Wajib alamat `@newsletter` |
| Status vektor | Terverifikasi oleh uji validasi + port di `test/phase2-runtime.test.mjs` (tanpa vektor byte; wire DEFERRED) |

## D-1487-I — Antrean kirim (permukaan lokal)

| Kolom | Isi |
|---|---|
| Nama bentuk | send queue (local) |
| Kunci konten publik | (bukan kunci konten) — kelas `SendQueue` di `src/services/send-queue.ts` |
| Bentuk proto | Tidak ada; antrean memanggil port kirim terinjeksi `(chatId, content) => Promise<unknown>` (pemanggil mewiring `MessagesService.send`) |
| Aturan generate | Opsi tercatat: `minDelayMs` (jeda global antar kirim), `perChatDelayMs` (jeda per chat), `maxPerMinute` (plafon kirim per jendela 60 detik bergulir). Contoh tercatat: 1500 / 3000 / 20. Semua angka tersanitasi (finite, ≥ 0; maxPerMinute ≥ 1). Kirim serial: satu pengiriman berjalan pada satu waktu, urutan FIFO per antrean; jeda ditegakkan dari cap waktu mulai kirim terakhir (global dan per chat) lewat jam + `sleep` terinjeksi. `send()` mengembalikan promise yang settle dengan hasil port kirim entri itu; kegagalan satu entri tidak membunuh antrean. `idle()` menunggu antrean kosong + tak ada kirim berjalan. `dispose()` menolak entri menunggu dengan `runtime/send-queue-disposed` dan melepas semua state; peta cap waktu per chat terbatas 1.000 entri |
| Syarat relay | Mengikuti jalur kirim port |
| Syarat kutipan dan sebutan | Mengikuti konten |
| Peringatan render | Plafon per menit adalah jendela bergulir atas cap waktu mulai, bukan jendela kalender |
| Aturan pengalamatan | chatId wajib string tidak kosong per entri |
| Status vektor | Terverifikasi oleh uji perilaku di `test/phase2-runtime.test.mjs` (tanpa vektor byte) |

## D-1487-J — Memori versi WA Web (permukaan lokal)

| Kolom | Isi |
|---|---|
| Nama bentuk | wa web version store (local) |
| Kunci konten publik | (bukan kunci konten) — fungsi `createVersionStore` + `compareVersions` di `src/services/version-store.ts` |
| Bentuk proto | Bukan proto: berkas JSON lokal `{ "version": [n, n, n] }` ditulis atomik (tulis berkas sementara + rename). Endpoint dan bentuk jawaban pengambil versi terbaru TIDAK tercatat di pohon — pengambilan berjalan lewat port `fetchLatest` terinjeksi |
| Aturan generate | Semantik tercatat: versi terbaru yang pernah diketahui diingat di disk; restart atau kegagalan pengambilan tidak pernah jatuh kembali ke revisi yang lebih tua. `resolve()`: baca tersimpan → tanya `fetchLatest` (bila ada) → kembalikan yang lebih baru; yang lebih baru dari pengambilan dipersist sebelum dikembalikan; kegagalan pengambilan dengan tersimpan yang ada mengembalikan tersimpan; tanpa keduanya ditolak `runtime/version-unavailable`. Versi wajib larik 1..8 bilangan bulat aman ≥ 0 (tersanitasi di setiap batas: berkas, port, argumen); perbandingan leksikografik per komponen, komponen hilang dianggap 0. Port penyimpanan mentah (`read`/`write`) dapat diinjeksi menggantikan berkas |
| Syarat relay | Tidak berlaku |
| Syarat kutipan dan sebutan | Tidak berlaku |
| Peringatan render | Berkas rusak / bentuk salah di disk diperlakukan sebagai "tidak ada tersimpan", bukan crash — tetapi versi dari port yang rusak ditolak terstruktur |
| Aturan pengalamatan | Tidak berlaku |
| Status vektor | Terverifikasi oleh uji perilaku di `test/phase2-runtime.test.mjs` (tanpa vektor byte) |

## D-1487-K — Unduh media view-once (permukaan lokal)

| Kolom | Isi |
|---|---|
| Nama bentuk | view-once download (local) |
| Kunci konten publik | (bukan kunci konten) — fungsi `downloadViewOnce` + kelas `ViewOnceDownloader` di `src/services/view-once-download.ts` |
| Bentuk proto | Tidak ada bentuk keluar baru: unduhan memakai permukaan media pohon yang ada (`MediaService.downloadMedia` lewat port terinjeksi `(request) => Promise<Uint8Array>`) |
| Aturan generate | Tercatat: bekerja pada pesan view-once itu sendiri atau pada balasan kepadanya (pesan yang mengutipnya), dan memberi error jelas bila kunci media sudah hilang. Masukan: pesan tersimpan pohon (`StoredMessage`) + pesan dikutip opsional. Ekstraksi: konten media (image/video) pesan; penanda view-once dari amplop tersimpan (`viewOnce`) atau bendera `viewOnce` pada konten media; pesan tanpa penanda view-once ditolak `runtime/not-view-once`; media tanpa `mediaKey` ditolak `runtime/view-once-key-missing` (error jelas yang tercatat); media tanpa url/directPath ditolak `runtime/view-once-no-locator`. Hasil tercatat: `{ type: 'image' \| 'video', data, caption? }` |
| Syarat relay | Tidak berlaku |
| Syarat kutipan dan sebutan | Jalur balasan: kutipan pada konten (`quoted`) hanya penunjuk — byte media selalu dari pesan dikutip yang diserahkan pemanggil (resolusi kutipan adalah urusan pemanggil lewat store pohon) |
| Peringatan render | Kegagalan port unduh diteruskan apa adanya (error terstruktur permukaan media) |
| Aturan pengalamatan | Mengikuti chat pesan |
| Status vektor | Terverifikasi oleh uji ekstraksi + port di `test/phase2-runtime.test.mjs` (tanpa vektor byte) |

## D-1709-A — Pemulihan kredensial view-once dari byte mentah + recent-message LRU (permukaan lokal)

| Kolom | Isi |
|---|---|
| Nama bentuk | view-once credential recovery (local) |
| Kunci konten publik | (bukan kunci konten) — `RecentMessageStore`, `extractViewOnceFromRawMessage`, `hasUsableMediaCredentials`, metode `ViewOnceDownloader.downloadViewOnceFromRaw` di `src/services/view-once-download.ts` |
| Bentuk proto | Tidak ada bentuk keluar baru: byte mentah didekode parser pesan pohon sendiri (`parseMessageProto`, yang sudah membuka amplop view-once + `deviceSentMessage`); tidak ada nomor field baru yang dikarang |
| Aturan generate | Store LRU pesan-terkini: kapasitas bawaan 3000 pesan, TTL 24 jam, eviksi LRU + kedaluwarsa malas (tanpa timer). Unduhan yang salinan langsungnya kehilangan `mediaKey` memulihkan kredensial dari salinan teringat dengan id+chat yang sama sebelum gagal `runtime/view-once-key-missing`. Addendum: `onPlaceholderResend` mengingat pesan hasil pemulihan placeholder ke store yang sama (amplop `deviceSentMessage` dibuka di tingkat record lebih dulu) |
| Status vektor | Terverifikasi oleh uji perilaku di `test/fix305-features2.test.mjs` (tanpa vektor byte baru; dekode byte memakai parser yang vektornya sudah ada) |

## D-1715-A — Gate kecukupan pesan tersimpan view-once (permukaan lokal)

| Kolom | Isi |
|---|---|
| Nama bentuk | stored-message sufficiency gate (local) |
| Kunci konten publik | (bukan kunci konten) — `isSufficientStoredMessage` + opsi `getMessage` pada `ViewOnceDownloader` |
| Aturan generate | Pesan cached yang placeholder (konten tanpa muatan apa pun) atau membawa slot media tanpa kredensial yang dapat dipakai DITOLAK sebagai tidak-cukup di titik lookup unduhan view-once: dicoba ulang lewat port `getMessage` bila terpasang, lalu fallback `direct \|\| fromRecent` (salinan teringat di `RecentMessageStore`) |
| Status vektor | Terverifikasi oleh uji perilaku di `test/fix305-features2.test.mjs` |

## D-1710-A — Unduhan media terenkripsi yang bisa di-resume (permukaan lokal)

| Kolom | Isi |
|---|---|
| Nama bentuk | resumable encrypted download (local) |
| Kunci konten publik | (bukan kunci konten) — perilaku `MediaService.downloadMedia` di `src/services/media.ts` |
| Aturan generate | Badan yang terpotong (stream gagal di tengah baca, atau berakhir di bawah panjang yang diiklankan header `content-length`/`content-range`) dilanjutkan dengan header `Range: bytes=<diterima>-`; balasan 206 ditambahkan, balasan 200 mengulang dari nol; total percobaan fetch ≤8 per unduhan. Batas byte + timeout per-baca tetap berlaku atas seluruh badan gabungan. Kegagalan HTTP dan penolakan fetch mentah tetap satu-percobaan `service/download-failed` (jalur failover host tidak berubah). Validasi padding PKCS#7 sudah ada lewat jalur dekripsi AES-CBC pohon (`decipher.final()` → `service/media-decrypt-failed`) |
| Status vektor | Terverifikasi oleh uji perilaku di `test/fix305-features2.test.mjs` (fetch palsu offline) |
