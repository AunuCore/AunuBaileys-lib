# Fragmen Katalog Fase 2 — Stiker Status/Musik, Wake-Phrase Suara, HTML-App (D-1481-E/F/G)

Fragmen ini adalah entri katalog untuk D-1481-E, D-1481-F, dan
D-1481-G. Fragmen ini TIDAK menggantikan `spec/content-catalog.md`;
koordinator menggabungkannya ke katalog utama. Bahasa dokumen:
Bahasa Indonesia, mengikuti templat entri katalog utama (Bagian 2).

## Fakta tercatat yang menjadi satu-satunya dasar

Recon-1481 mencatat, per delta, hanya hal berikut:

- **D-1481-E:** nama-nama `buildMusicMessage`, `musicSticker`,
  `channelSticker`, `link/location/messageSticker`, dan
  `isMusicHostAllowed` (allowlist host). Katalog utama memuat vektor
  stiker basic/audio/pack saja. TIDAK tercatat: nomor field, layout
  sub-pesan, daftar host allowlist, batas/kap, atau vektor apa pun.
- **D-1481-F:** nama-nama `bindVoiceRecognition`,
  `matchVoiceWakePhrase`, `get/removeVoiceWakePhrase`. TIDAK
  tercatat: mesin pengenalan suara, format audio, atau bentuk wire
  apa pun. Pencocokan frasa adalah logika lokal murni (bukan fakta
  wire), jadi permukaan lokalnya dibangun nyata; mesin pengenalan
  sungguhan hanya lewat port suntikan pemanggil.
- **D-1481-G:** validasi HTML-app dengan **budget 960 KB** dan
  **ceiling 1 MB**, penyebutan "visibility/storage guards" (tanpa
  rincian aturan), dan prelude multiplayer (`html-multiplayer.js`,
  room/seat lewat wss, reconnect backoff — tanpa angka backoff,
  tanpa layout node/pesan, tanpa kap seat yang tercatat).

Recon-1481 sendiri menyatakan rincian sisi donor TIDAK diverifikasi
per-fungsi — catatan alokasi, bukan implementasi terverifikasi.

Konsekuensi (invarian D + aturan kejujuran pohon):

- Tidak ada vektor emas di fragmen ini: hex untuk bentuk yang tak
  tercatat akan menjadi karangan. Vektor ditulis hanya bila bentuk
  wire-nya kelak tercatat dan encoder v3 menghasilkannya.
- Satuan ukuran pada D-1481-G dibaca sebagai biner (1 KB = 1024 byte):
  budget = 983040 byte, ceiling = 1048576 byte. Ini pembacaan yang
  dinyatakan eksplisit di sini, bukan fakta tambahan dari recon.

## D-1481-E — Stiker status/musik + allowlist host

#### Konstruktor pesan musik (music-message)

| Kolom | Isi |
|---|---|
| Nama bentuk | music message (konstruktor `buildMusicMessage`) |
| Kunci konten publik | (belum ada — DEFERRED) |
| Bentuk proto | TIDAK TERCATAT di recon-1481 |
| Aturan generate | Masukan deskriptif (rancangan API sendiri, bukan fakta wire) tervalidasi di `src/services/status-stickers.ts`: `title` string tidak kosong wajib; `artist` opsional string tidak kosong; `url` wajib dan diparse sebagai URL dulu (https saja, tanpa kredensial) sebelum host-nya dicek; `durationSeconds` opsional disanitasi integer aman non-negatif. Bila pemanggil memasok allowlist, host URL yang di luar allowlist ditolak terstruktur `content/music-host-not-allowed`. Sesudah validasi: ditolak DEFERRED |
| Syarat relay | Tidak dapat ditetapkan — bentuk wire tak tercatat |
| Syarat kutipan dan sebutan | Tidak tercatat |
| Peringatan render | Tidak tercatat |
| Aturan pengalamatan | Tidak tercatat |
| Status vektor | Belum ada — DEFERRED: bentuk wire tak tercatat di recon-1481 |

#### Pemeriksa allowlist host musik (music-host-allowlist)

| Kolom | Isi |
|---|---|
| Nama bentuk | music host allowlist check (`isMusicHostAllowed`) — bukan bentuk konten, pemeriksa batas |
| Kunci konten publik | (bukan kunci konten) |
| Bentuk proto | — (tidak ada bentuk wire) |
| Aturan generate | Fungsi murni di `src/services/status-stickers.ts`. URL diparse DULU (`new URL`), skema wajib https, kredensial pada URL ditolak; yang dibandingkan dengan allowlist adalah `hostname` hasil parse, bukan string mentah (pola yang sama dengan `parseMediaHost` di `src/services/media.ts`: string yang "berakhiran host sah" tetapi parse-nya menuju host lain tidak lolos). Entri allowlist adalah hostname polos: entri bermetacharacter URL ditolak saat allowlist dibangun. Kecocokan = hostname sama persis atau subdomain dari entri. **Isi allowlist bawaan TIDAK tercatat di recon-1481**, jadi tanpa allowlist yang dipasok pemanggil tidak ada host yang lolos (fail-closed), dan faset "daftar host bawaan" berstatus DEFERRED |
| Syarat relay | — |
| Syarat kutipan dan sebutan | — |
| Peringatan render | — |
| Aturan pengalamatan | — |
| Status vektor | Tidak berlaku (bukan bentuk ter-encode); perilaku dibuktikan uji unit pada `test/phase2-stickers.test.mjs` |

#### Konstruktor stiker musik / kanal / tautan / lokasi / pesan (stickers)

| Kolom | Isi |
|---|---|
| Nama bentuk | music sticker / channel sticker / link sticker / location sticker / message sticker |
| Kunci konten publik | (belum ada — kelimanya DEFERRED) |
| Bentuk proto | TIDAK TERCATAT di recon-1481 (kelimanya). Bentuk ini BUKAN stiker basic (field 26), stiker bersuara, atau paket stiker — ketiganya sudah terisi di katalog utama |
| Aturan generate | Masukan deskriptif tervalidasi per konstruktor di `src/services/status-stickers.ts`: setiap konstruktor wajib `stickerRef` string tidak kosong (referensi stiker sisi pemanggil); music sticker membawa blok musik yang divalidasi sama seperti music-message (termasuk cek allowlist bila dipasok); channel sticker wajib `channelId` string tidak kosong; link sticker wajib `url` terparse https; location sticker wajib koordinat finite dalam rentang bumi (aturan yang sama dengan entri Lokasi katalog utama); message sticker wajib kunci pesan lengkap (chat + id tidak kosong). Sesudah validasi: masing-masing ditolak DEFERRED dengan `content/sticker-constructor-deferred` yang menyebut konstruktornya sendiri |
| Syarat relay | Tidak dapat ditetapkan — bentuk wire tak tercatat |
| Syarat kutipan dan sebutan | Tidak tercatat (message sticker: kunci pesan adalah referensi; perlakuan contextInfo tidak tercatat) |
| Peringatan render | Tidak tercatat |
| Aturan pengalamatan | Tidak tercatat |
| Status vektor | Belum ada — DEFERRED per konstruktor: bentuk wire tak tercatat di recon-1481 |

## D-1481-F — Voice wake-phrase

#### Pencocokan frasa bangun suara (voice-wake)

| Kolom | Isi |
|---|---|
| Nama bentuk | voice wake-phrase — permukaan LOKAL, bukan bentuk konten wire |
| Kunci konten publik | (bukan kunci konten) |
| Bentuk proto | — (tidak ada; tidak ada bentuk wire yang tercatat atau diklaim) |
| Aturan generate | Di `src/services/voice-wake.ts`: `matchVoiceWakePhrase(transcript, phrase)` adalah fungsi murni — kedua sisi dinormalisasi (huruf kecil, tanda baca dibuang, spasi dirapikan) lalu transkrip cocok bila sama dengan frasa atau diawali frasa + batas kata; hasil cocok membawa sisa transkrip sesudah frasa. Frasa per cakupan disimpan pada instance `VoiceWakePhraseStore` (tanpa singleton modul; maks 1000 cakupan, frasa maks 128 karakter) dengan `set/get/removeVoiceWakePhrase`. `bindVoiceRecognition(port, { scope, onWake })` mengikat port pengenalan suntikan pemanggil (kontrak port: `subscribe(handler) → unsubscribe`): setiap transkrip dari port dicocokkan terhadap frasa cakupan itu, dan `onWake` hanya dipanggil saat cocok; `dispose()` pada ikatan melepas langganan dan idempoten. Mesin pengenalan suara sungguhan (audio, model, jaringan) TIDAK tercatat di recon-1481 dan TIDAK dibangun — faset itu DEFERRED, port adalah satu-satunya jalurnya |
| Syarat relay | — |
| Syarat kutipan dan sebutan | — |
| Peringatan render | — |
| Aturan pengalamatan | — |
| Status vektor | Tidak berlaku (bukan bentuk ter-encode); perilaku dibuktikan uji unit pada `test/phase2-stickers.test.mjs` |

## D-1481-G — Validasi HTML-app + prelude multiplayer

#### Validasi HTML-app (html-app-validation)

| Kolom | Isi |
|---|---|
| Nama bentuk | HTML-app validation — validasi batas lokal, bukan bentuk konten wire |
| Kunci konten publik | (bukan kunci konten) |
| Bentuk proto | — (tidak ada bentuk wire yang tercatat untuk app itu sendiri) |
| Aturan generate | Di `src/services/html-app.ts`: `validateHtmlApp` menerima sumber HTML (string atau bytes) dan mengukur ukuran byte UTF-8-nya. **Ceiling 1 MB (1048576 byte) ditegakkan terstruktur**: sumber di atas ceiling ditolak `htmlapp/size-ceiling-exceeded`. **Budget 960 KB (983040 byte)**: sumber di atas budget tetapi di bawah ceiling diterima dengan laporan `withinBudget: false` (peringatan eksplisit pada hasil, bukan penolakan, bukan lolos senyap). Hasil validasi melaporkan ukuran, budget, ceiling, dan daftar faset guard yang DEFERRED. Aturan rincian "visibility/storage guards" TIDAK tercatat di recon-1481: deklarasi `visibility` / `storage` dari pemanggil hanya divalidasi bentuknya (visibility salah satu string terdaftar pada API lokal ini; kuota storage disanitasi integer aman non-negatif dan tidak boleh melampaui ceiling) dan penegakan semantiknya dilaporkan DEFERRED — tidak dikarang, tidak dibuang senyap |
| Syarat relay | — |
| Syarat kutipan dan sebutan | — |
| Peringatan render | Tidak tercatat |
| Aturan pengalamatan | — |
| Status vektor | Tidak berlaku (bukan bentuk ter-encode); ambang dibuktikan uji unit pada `test/phase2-stickers.test.mjs` |

#### Prelude multiplayer HTML-app (html-multiplayer-prelude)

| Kolom | Isi |
|---|---|
| Nama bentuk | HTML-app multiplayer prelude — deskriptor lokal pembuka sesi |
| Kunci konten publik | (bukan kunci konten) |
| Bentuk proto | TIDAK TERCATAT di recon-1481: tidak ada layout node/pesan wss, tidak ada format room/seat di wire |
| Aturan generate | Di `src/services/html-app.ts`: `buildMultiplayerPrelude` memvalidasi `roomId` string tidak kosong (maks 128), `seat` opsional integer aman 0..1023 (kap API lokal, bukan fakta wire), dan `url` yang diparse DULU dengan skema wajib `wss:` dan tanpa kredensial. Hasilnya deskriptor lokal `{ kind, roomId, seat, url, reconnect }`. Jadwal reconnect backoff adalah rancangan API lokal (bukan fakta tercatat): `multiplayerReconnectDelayMs(attempt)` = min(30000, 500 × 2^attempt), attempt disanitasi 0..20. Transport wss sungguhan (jabat tangan room/seat di wire, pesan sesi) TIDAK tercatat dan berstatus DEFERRED — prelude ini tidak membuka soket apa pun |
| Syarat relay | Tidak dapat ditetapkan — bentuk wire tak tercatat |
| Syarat kutipan dan sebutan | — |
| Peringatan render | Tidak tercatat |
| Aturan pengalamatan | — |
| Status vektor | Belum ada — DEFERRED untuk faset transport: bentuk wire tak tercatat di recon-1481 |

## Syarat pencabutan status DEFERRED (per faset, sendiri-sendiri)

Satu faset hanya boleh dicabut bila untuk faset itu sendiri tersedia
fakta tercatat baru dari sumber protokol yang dapat dirujuk (nomor
field/layout untuk konstruktor stiker; daftar host untuk allowlist
bawaan; aturan guard untuk HTML-app; layout wss untuk multiplayer;
mesin pengenalan untuk wake-phrase), lalu entri ini diperbarui,
vektor emas nyata ditulis dari encoder v3 bila fasetnya berbentuk
konten, dan uji ditambahkan pada perubahan yang sama. Pencabutan
satu faset tidak mencabut faset lain.
