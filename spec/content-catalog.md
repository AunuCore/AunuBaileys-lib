# Katalog Tipe Konten — Library WhatsApp Independen AunuCore v3

Status: Spesifikasi Fase 0 — draf kerja lokal
Tanggal: 27 November 2026

## 1. Tujuan dan aturan katalog

Dokumen ini adalah kerangka katalog tipe konten generasi v3 beserta format entri dan format vektor emasnya. Aturan yang mengikat:

- Tipe konten bersifat spec-first. Tidak ada tipe yang dirilis tanpa entri katalog yang lengkap dan vektor emas yang lulus uji encode dan decode tanpa stub.
- Katalog adalah satu-satunya sumber kebenaran per tipe untuk: bentuk proto, aturan generate, syarat relay, dan peringatan render — termasuk aturan pengalamatan LID/PN yang dirujuk dokumen pipa kirim–terima.
- Fase 0 menetapkan kerangka, format, tabel status seluruh bentuk, dan tiga entri terisi penuh sebagai pola. Pengisian entri lain adalah pekerjaan Fase 2 yang memperbarui dokumen ini pada perubahan yang sama.

## 2. Format entri per tipe

Setiap entri katalog memakai templat tetap berikut:

| Kolom | Isi wajib |
|---|---|
| Nama bentuk | Nama bentuk protokol dalam Bahasa Inggris generik |
| Kunci konten publik | Nama kunci pada gabungan konten publik v3 (diisi saat nama API v3 ditetapkan) |
| Bentuk proto | Pesan protobuf pembawa dan field-field yang relevan, termasuk `contextInfo` bila ada |
| Aturan generate | Cara membangun dari masukan pemanggil: field wajib, bawaan, validasi bentuk, dan penolakan terstruktur untuk masukan salah tipe |
| Syarat relay | Apa yang wajib dilakukan jalur relay: node `<biz>` (ya/tidak), stempel `messageSecret` (ya/tidak dan oleh fungsi mana), perlakuan terhadap kunci pesan dan participant |
| Syarat kutipan dan sebutan | Perlakuan `contextInfo`: pesan yang dikutip, daftar sebutan, penanda diteruskan, dan label khusus bila ada |
| Peringatan render | Perilaku server/penerima yang diketahui: dibuang server, tidak tampil pada alamat tertentu, degradasi bentuk, dan sejenisnya |
| Aturan pengalamatan | Bentuk alamat yang wajib atau dilarang (PN / LID / mengikuti mode chat) |
| Status vektor | Belum ada / draf / terverifikasi — beserta nama vektor pada Bagian 3 |

## 3. Format vektor emas

Vektor emas adalah blok JSON dengan bentuk tetap:

```json
{
  "name": "nama-vektor-unik",
  "shape": "nama-bentuk",
  "bytes": "hex-dari-bentuk-ter-encode",
  "notes": "penjelasan singkat: masukan yang menghasilkan byte ini dan hal yang dibuktikan vektor"
}
```

Aturan vektor:

- `bytes` adalah hex huruf kecil tanpa pemisah, dari bentuk protobuf pesan yang ter-encode penuh (bukan potongan), supaya uji decode dapat merekonstruksi bentuk yang sama.
- Satu tipe mempunyai minimal: satu vektor generate (masukan pemanggil → byte) dan satu vektor relay bila syarat relay-nya tidak kosong.
- Vektor yang membuktikan peringatan render atau syarat `<biz>`/`messageSecret` menyebut pembuktiannya di `notes`.
- Vektor tidak memuat kunci privat, rahasia sesi, atau `messageSecret` sungguhan dari sesi live; nilai rahasia pada vektor adalah nilai uji tetap yang dibuat untuk vektor.

## 4. Contoh entri terisi penuh

### 4.1 Teks percakapan sederhana

| Kolom | Isi |
|---|---|
| Nama bentuk | conversation text |
| Kunci konten publik | (menunggu nama API v3) — masukan berupa string teks |
| Bentuk proto | Pesan dengan field teks percakapan terisi string UTF-8 apa adanya; tanpa `contextInfo` kecuali ada kutipan/sebutan (lihat 4.2) |
| Aturan generate | Teks wajib string tidak kosong; teks kosong ditolak dengan error terstruktur sebelum encode. Tidak ada pemotongan atau normalisasi senyap |
| Syarat relay | Node `<biz>`: tidak. Stempel `messageSecret`: tidak. Relay meneruskan teks apa adanya dengan kunci pesan baru |
| Syarat kutipan dan sebutan | Tidak ada pada bentuk dasar ini |
| Peringatan render | Tidak ada yang diketahui; bentuk paling stabil di semua klien |
| Aturan pengalamatan | Mengikuti mode chat (PN atau LID) |
| Status vektor | Terverifikasi sebagai pola Fase 0 — vektor `text-conversation-basic` |

Vektor:

```json
{
  "name": "text-conversation-basic",
  "shape": "conversation text",
  "bytes": "0a0a48616c6f2064756e6961",
  "notes": "Pola Fase 0: hex diisi pada Fase 1 dari encoder v3 sendiri atas masukan teks ASCII pendek tetap; membuktikan round-trip generate dan decode bentuk dasar."
}
```

Catatan kejujuran pola: pada Fase 0 belum ada encoder v3, sehingga nilai `bytes` pada ketiga contoh ditandai tertunda secara eksplisit. Menulis hex karangan tanpa encoder akan membuat vektor emas bohong; status vektor pada tabel Bagian 5 mencerminkan hal ini.

### 4.2 Teks dengan kutipan (extended text + contextInfo)

| Kolom | Isi |
|---|---|
| Nama bentuk | extended text with quoted message |
| Kunci konten publik | (menunggu nama API v3) — teks + referensi pesan yang dikutip + daftar sebutan opsional |
| Bentuk proto | Pesan teks diperluas (extended text) dengan `contextInfo` berisi: ID pesan yang dikutip, participant pengirim pesan asal, dan protobuf pesan asal yang dikutip (stub pesan asal sesuai bentuk aslinya); daftar sebutan berada pada field sebutan di `contextInfo` |
| Aturan generate | Pesan yang dikutip wajib mempunyai kunci lengkap (ID, chat, pengirim) yang lolos validasi bentuk; pengirim non-string atau ID kosong ditolak terstruktur. Sebutan wajib larik string; elemen non-string ditolak terstruktur, bukan dibiarkan meledak saat encode. Pratinjau tautan, bila diminta, dibangun pada jalur generate yang sama |
| Syarat relay | Node `<biz>`: tidak. Stempel `messageSecret`: tidak. Relay mempertahankan `contextInfo` kutipan apa adanya; mengganti kunci pesan luar tidak mengubah ID yang dikutip |
| Syarat kutipan dan sebutan | Inilah bentuk pembawa kutipan baku. Penanda diteruskan dan skor penerusan hanya diisi bila pesan asal memang terusan; jangan mengarang penanda |
| Peringatan render | Stub pesan asal yang bentuknya tidak sesuai tipe asalnya dapat membuat kutipan tampil kosong di sebagian klien; vektor wajib memakai stub sesuai tipe asal |
| Aturan pengalamatan | Mengikuti mode chat (PN atau LID); participant pada `contextInfo` dinormalisasi oleh lapisan identitas |
| Status vektor | Terverifikasi sebagai pola Fase 0 — vektor `text-extended-quoted-basic` |

Vektor:

```json
{
  "name": "text-extended-quoted-basic",
  "shape": "extended text with quoted message",
  "bytes": "326e0a0f42616c6173616e20756e74756b6d758a015a0a05514d534731121536323832323240732e77686174736170702e6e65741a0c0a0a506573616e206173616c221536323831313140732e77686174736170702e6e65747a1536323833333340732e77686174736170702e6e6574",
  "notes": "Pola Fase 0: hex diisi pada Fase 1. Membuktikan contextInfo kutipan (ID, participant, stub) bertahan pada generate dan relay, dan sebutan ter-encode sebagai daftar JID."
}
```

### 4.3 Kartu interaktif

| Kolom | Isi |
|---|---|
| Nama bentuk | interactive card (native flow) |
| Kunci konten publik | (menunggu nama API v3) — judul/isi/tombol terstruktur, termasuk varian carousel kartu |
| Bentuk proto | Pesan interaktif (native flow) dengan badan, kaki, dan parameter aksi terstruktur; dibungkus sesuai bentuk envelope interaktif protokol. Varian carousel membawa daftar kartu, masing-masing dengan bentuk interaktif yang sama |
| Aturan generate | Struktur tombol dan kartu wajib lolos validasi bentuk penuh sebelum encode: daftar tombol wajib larik, setiap entri wajib objek tidak null, dan kartu kosong (tanpa badan dan tanpa aksi) ditolak terstruktur. Membangun pesan alir kosong yang lolos penjaga relay adalah cacat yang dilarang |
| Syarat relay | Node `<biz>`: **wajib selalu ada** pada stanza relay. Stempel `messageSecret`: **wajib**, distempel oleh fungsi pembangunan bersama generate↔relay (dokumen pipa, Bagian 8). Relay yang menyalin protobuf mentah tanpa kedua hal ini adalah cacat |
| Syarat kutipan dan sebutan | `contextInfo` mengikuti aturan umum; envelope pembungkus bot/forwarded, bila dipakai, dibangun oleh pembangun envelope yang sama untuk generate dan relay |
| Peringatan render | **Terbukti pada probe 2.x:** pesan interaktif tanpa node `<biz>` diterima server tetapi tidak pernah di-render penerima. **Terbukti live 26 November 2026:** bentuk interaktif yang dialamatkan ke LID (`@lid`) ter-echo server tetapi tidak tampil di penerima |
| Aturan pengalamatan | **Wajib bentuk PN penerima.** Bila PN tidak diketahui, tahan pengiriman dengan error terstruktur sesuai dokumen pipa Bagian 9 |
| Status vektor | Terverifikasi sebagai pola Fase 0 — vektor `interactive-card-biz-basic` (wajib membuktikan node `<biz>` dan stempel pada hasil relay, bukan hanya generate) |

Vektor:

```json
{
  "name": "interactive-card-biz-basic",
  "shape": "interactive card (native flow)",
  "bytes": "ea02500a0d0a0b4a7564756c204b6172747512160a14497369206b6172747520696e746572616b7469661a0c0a0a4b616b69206b6172747532190a150a03637461120e7b226964223a226374612d31227d18019a02221a204242424242424242424242424242424242424242424242424242424242424242",
  "notes": "Pola Fase 0: hex diisi pada Fase 1. Membuktikan tiga hal sekaligus: bentuk native flow ter-encode, jalur relay memasang node biz, dan messageSecret distempel oleh fungsi bersama."
}
```
Vektor varian carousel (bentuk yang sama, field carousel 7 pada bentuk interaktif: cards 1, messageVersion 2, carouselCardType 3):

```json
{
  "name": "interactive-carousel-basic",
  "shape": "interactive card (native flow)",
  "bytes": "ea0258120c0a0a50696c696820736174753a480a2c0a090a074b61727475203112070a05497369203132160a120a03637461120b7b226964223a226331227d18010a140a090a074b61727475203212070a05497369203210011801",
  "notes": "Dua kartu carousel, kartu pertama membawa satu tombol native flow; kartu kosong di dalam carousel ditolak oleh validasi yang sama."
}
```


### 4.4 Entri Fase 2 — seluruh bentuk lain (diisi dari encoder v3)

Seluruh entri di bawah diisi pada Fase 2 dari encoder v3 sendiri (`src/services/message-proto.ts`); setiap vektor adalah hex nyata hasil build bentuk tersebut dan lulus uji round-trip build→parse pada `test/content.test.mjs`. Nomor field adalah fakta skema pesan yang dipelihara.

#### Media gambar

| Kolom | Isi |
|---|---|
| Nama bentuk | Media gambar |
| Kunci konten publik | `image` |
| Bentuk proto | Pesan gambar (field 3): url 1, mimetype 2, caption 3, fileSha256 4, fileLength 5, height 6, width 7, mediaKey 8, fileEncSha256 9, directPath 11, mediaKeyTimestamp 12, jpegThumbnail 16, contextInfo 17, viewOnce 25 |
| Aturan generate | url/mimetype wajib string tidak kosong; fileSha256 wajib 32 byte; angka disanitasi non-negatif |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo baku (kutipan + sebutan) |
| Peringatan render | Tidak ada yang diketahui |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `image-basic` |

Vektor:

```json
{
  "name": "image-basic",
  "shape": "Media gambar",
  "bytes": "1ab6010a1e68747470733a2f2f63646e2e6578616d706c652e746573742f6d2f616263120a696d6167652f6a7065671a0b466f746f206b7563696e672220111111111111111111111111111111111111111111111111111111111111111128d209422033333333333333333333333333333333333333333333333333333333333333334a2022222222222222222222222222222222222222222222222222222222222222225a062f6d2f6162636080e2cfaa0630d80438a006",
  "notes": "Media tetap uji (sha 0x11×32, kunci 0x33×32) dengan caption; membuktikan field media inti + caption."
}
```

#### Media video

| Kolom | Isi |
|---|---|
| Nama bentuk | Media video |
| Kunci konten publik | `video` |
| Bentuk proto | Pesan video (field 9; varian catatan video pada field 66): url 1, mimetype 2, fileSha256 3, fileLength 4, seconds 5, mediaKey 6, caption 7, gifPlayback 8, height 9, width 10, fileEncSha256 11, directPath 13, mediaKeyTimestamp 14, jpegThumbnail 16, contextInfo 17, viewOnce 20 |
| Aturan generate | Sama dengan gambar; ptv=true memilih field catatan video |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | Varian ptv adalah bentuk tersendiri di field 66 |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `video-basic` |

Vektor:

```json
{
  "name": "video-basic",
  "shape": "Media video",
  "bytes": "4ab7010a1e68747470733a2f2f63646e2e6578616d706c652e746573742f6d2f6162631209766964656f2f6d70343a0b4b6c69702070656e64656b1a20111111111111111111111111111111111111111111111111111111111111111120d209322033333333333333333333333333333333333333333333333333333333333333335a2022222222222222222222222222222222222222222222222222222222222222226a062f6d2f6162637080e2cfaa06280c48d00550800a",
  "notes": "Video biasa dengan durasi dan dimensi."
}
```

#### Media video (vektor ptv)

| Kolom | Isi |
|---|---|
| Nama bentuk | Media video (vektor ptv) |
| Kunci konten publik | `video` |
| Bentuk proto | Sama dengan video-basic pada field 66 |
| Aturan generate | ptv=true |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | — |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `video-ptv-basic` |

Vektor:

```json
{
  "name": "video-ptv-basic",
  "shape": "Media video (vektor ptv)",
  "bytes": "9204a4010a1e68747470733a2f2f63646e2e6578616d706c652e746573742f6d2f6162631209766964656f2f6d70341a20111111111111111111111111111111111111111111111111111111111111111120d209322033333333333333333333333333333333333333333333333333333333333333335a2022222222222222222222222222222222222222222222222222222222222222226a062f6d2f6162637080e2cfaa062805",
  "notes": "Membuktikan pemilihan field catatan video."
}
```

#### Media audio

| Kolom | Isi |
|---|---|
| Nama bentuk | Media audio |
| Kunci konten publik | `audio` |
| Bentuk proto | Pesan audio (field 8): url 1, mimetype 2, fileSha256 3, fileLength 4, seconds 5, ptt 6, mediaKey 7, fileEncSha256 8, directPath 9, mediaKeyTimestamp 10, contextInfo 17, waveform 19 |
| Aturan generate | ptt menandai pesan suara; waveform bytes opsional |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | — |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `audio-basic` |

Vektor:

```json
{
  "name": "audio-basic",
  "shape": "Media audio",
  "bytes": "42b3010a1e68747470733a2f2f63646e2e6578616d706c652e746573742f6d2f6162631216617564696f2f6f67673b20636f646563733d6f7075731a20111111111111111111111111111111111111111111111111111111111111111120d2093a203333333333333333333333333333333333333333333333333333333333333333422022222222222222222222222222222222222222222222222222222222222222224a062f6d2f6162635080e2cfaa0628073001",
  "notes": "Audio ptt dengan durasi."
}
```

#### Media stiker

| Kolom | Isi |
|---|---|
| Nama bentuk | Media stiker |
| Kunci konten publik | `sticker` |
| Bentuk proto | Pesan stiker (field 26): url 1, fileSha256 2, fileEncSha256 3, mediaKey 4, mimetype 5, height 6, width 7, directPath 8, fileLength 9, mediaKeyTimestamp 10, isAnimated 13, contextInfo 17, isAvatar 19, emojis 25 |
| Aturan generate | Media inti wajib seperti gambar |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | — |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `sticker-basic` |

Vektor:

```json
{
  "name": "sticker-basic",
  "shape": "Media stiker",
  "bytes": "d201a9010a1e68747470733a2f2f63646e2e6578616d706c652e746573742f6d2f6162632a0a696d6167652f776562701220111111111111111111111111111111111111111111111111111111111111111148d209222033333333333333333333333333333333333333333333333333333333333333331a20222222222222222222222222222222222222222222222222222222222222222242062f6d2f6162635080e2cfaa06308004388004",
  "notes": "Stiker WebP statis."
}
```

#### Media dokumen

| Kolom | Isi |
|---|---|
| Nama bentuk | Media dokumen |
| Kunci konten publik | `document` |
| Bentuk proto | Pesan dokumen (field 7): url 1, mimetype 2, title 3, fileSha256 4, fileLength 5, pageCount 6, mediaKey 7, fileName 8, fileEncSha256 9, directPath 10, mediaKeyTimestamp 11, jpegThumbnail 16, contextInfo 17, caption 20 |
| Aturan generate | fileName dan mimetype wajib tervalidasi (string tidak kosong) |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | — |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `document-basic` |

Vektor:

```json
{
  "name": "document-basic",
  "shape": "Media dokumen",
  "bytes": "3ac0010a1e68747470733a2f2f63646e2e6578616d706c652e746573742f6d2f616263120f6170706c69636174696f6e2f7064662220111111111111111111111111111111111111111111111111111111111111111128d2093a2033333333333333333333333333333333333333333333333333333333333333334a20222222222222222222222222222222222222222222222222222222222222222252062f6d2f6162635880e2cfaa061a074c61706f72616e3003420b6c61706f72616e2e706466",
  "notes": "Dokumen PDF dengan nama berkas dan jumlah halaman."
}
```

#### Peristiwa

| Kolom | Isi |
|---|---|
| Nama bentuk | Peristiwa |
| Kunci konten publik | `event` |
| Bentuk proto | Pesan peristiwa (field 75): contextInfo 1, isCanceled 2, name 3, description 4, location 5 (pesan lokasi), joinLink 6, startTime 7, endTime 8, extraGuestsAllowed 9 |
| Aturan generate | name wajib; startTime wajib angka; lokasi bersarang memakai koordinat double wire-1 |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo pada field 1 bentuk ini |
| Peringatan render | Agregasi respons peristiwa terpisah dari bentuk ini |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `event-basic` |

Vektor:

```json
{
  "name": "event-basic",
  "shape": "Peristiwa",
  "bytes": "da045d1a085261706174205254220d4261686173616e20727574696e2a1909cdcccccccccc18c0113333333333b35a401a0542616c6169321968747470733a2f2f6578616d706c652e746573742f6d65657438808bd2bb064090a7d2bb064801",
  "notes": "Peristiwa lengkap dengan lokasi, tautan gabung, dan tamu tambahan."
}
```

#### Pembuatan poll

| Kolom | Isi |
|---|---|
| Nama bentuk | Pembuatan poll |
| Kunci konten publik | `pollCreation` |
| Bentuk proto | Pesan pembuatan poll V3 (field 64): encKey 1, name 2, options 3 (Option: optionName 1, optionHash 2 = hex SHA-256 nama opsi), selectableOptionsCount 4, contextInfo 5 |
| Aturan generate | name wajib; daftar pilihan wajib tidak kosong dan setiap pilihan string tidak kosong (daftar kosong ditolak content/invalid-poll-options); selectableCount 1..jumlah pilihan; encKey 32 byte bila ada |
| Syarat relay | Node `<biz>`: tidak. Stempel: ya bila pemanggil memasok secret — PollManager menyamakan stempel messageSecret dengan encKey |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | Nilai kosong ditolak di batas |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `poll-creation-basic` |

Vektor:

```json
{
  "name": "poll-creation-basic",
  "shape": "Pembuatan poll",
  "bytes": "82048d020a204242424242424242424242424242424242424242424242424242424242424242120a4d616b616e206170613f1a480a044e6173691240376535353135306131393837303865366134366362623566323831373832643036663832353762376661343237376361353332336437383636303266376134641a470a034d69651240363933343335386630343130306166316637626339306230316461656534343336383464643361353437363134383439616562316539646335643466326635381a480a04536174651240343339396265346535633237663038366130383563373462643963633965303734663830373639313865336163343232353363306230313365333038343464322001",
  "notes": "Poll tiga pilihan, selectableCount 1, encKey = nilai uji 0x42×32."
}
```

#### Vote poll

| Kolom | Isi |
|---|---|
| Nama bentuk | Vote poll |
| Kunci konten publik | `pollVote` |
| Bentuk proto | Pesan pembaruan poll (field 50): pollCreationMessageKey 1 (kunci pesan), vote 2 (nilai terenkripsi: encPayload 1, encIv 2), senderTimestampMs 4 |
| Aturan generate | Kunci poll wajib lengkap; encPayload/encIv wajib bytes tidak kosong |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | Kunci pesan pembuatan poll adalah referensi, bukan contextInfo |
| Peringatan render | Vote terenkripsi sesuai aturan polling; dekripsi terdokumentasi di modul poll v3 |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `poll-vote-basic` |

Vektor:

```json
{
  "name": "poll-vote-basic",
  "shape": "Vote poll",
  "bytes": "9203500a390a1536323831313140732e77686174736170702e6e657410001a074d53474b455931221536323832323240732e77686174736170702e6e6574120c0a05010203040512030908072080d095ffbc31",
  "notes": "Vote terenkripsi contoh dengan payload/IV uji pendek."
}
```

#### Hasil poll

| Kolom | Isi |
|---|---|
| Nama bentuk | Hasil poll |
| Kunci konten publik | `pollResult` |
| Bentuk proto | Pesan snapshot hasil poll (field 88): name 1, pollVotes 2 (optionName 1, optionVoteCount 2), contextInfo 3 |
| Aturan generate | name wajib; votes larik {optionName, count non-negatif} |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | Permukaan kirim dipulihkan di lini sebelumnya |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `poll-result-basic` |

Vektor:

```json
{
  "name": "poll-result-basic",
  "shape": "Hasil poll",
  "bytes": "c2051f0a0a4d616b616e206170613f12080a044e617369100312070a034d69651001",
  "notes": "Snapshot dua pilihan dengan hitungan."
}
```

#### Album

| Kolom | Isi |
|---|---|
| Nama bentuk | Album |
| Kunci konten publik | `album` |
| Bentuk proto | Pesan album (field 83): expectedImageCount 2, expectedVideoCount 3, contextInfo 17 |
| Aturan generate | Hitungan eksplisit atau diturunkan dari items (hanya image/video; bentuk lain ditolak); tanpa keduanya ditolak |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | Kumpulan foto/video satu kiriman; item anak adalah pesan terpisah |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `album-basic` |

Vektor:

```json
{
  "name": "album-basic",
  "shape": "Album",
  "bytes": "9a050410021801",
  "notes": "Album 2 gambar + 1 video (bentuk hitungan)."
}
```

#### Kontak

| Kolom | Isi |
|---|---|
| Nama bentuk | Kontak |
| Kunci konten publik | `contacts` |
| Bentuk proto | Satu kartu: pesan kontak (field 4): displayName 1, vcard 16, contextInfo 17. Banyak kartu: larik kontak (field 13): displayName 1, contacts 2, contextInfo 17 |
| Aturan generate | list wajib tidak kosong; setiap kartu displayName + vcard string tidak kosong; tepat satu kartu memakai bentuk tunggal |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | — |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `contacts-basic` |

Vektor:

```json
{
  "name": "contacts-basic",
  "shape": "Kontak",
  "bytes": "6a740a0a447561206b6f6e74616b12320a0442756469820129424547494e3a56434152440a56455253494f4e3a332e300a464e3a427564690a454e443a564341524412320a0453617269820129424547494e3a56434152440a56455253494f4e3a332e300a464e3a536172690a454e443a5643415244",
  "notes": "Dua kartu kontak pada bentuk larik."
}
```

#### Kontak (vektor tunggal)

| Kolom | Isi |
|---|---|
| Nama bentuk | Kontak (vektor tunggal) |
| Kunci konten publik | `contacts` |
| Bentuk proto | Bentuk tunggal field 4 |
| Aturan generate | Satu kartu pada list |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | — |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `contact-single-basic` |

Vektor:

```json
{
  "name": "contact-single-basic",
  "shape": "Kontak (vektor tunggal)",
  "bytes": "22320a0442756469820129424547494e3a56434152440a56455253494f4e3a332e300a464e3a427564690a454e443a5643415244",
  "notes": "Membuktikan pemilihan bentuk kontak tunggal."
}
```

#### Lokasi

| Kolom | Isi |
|---|---|
| Nama bentuk | Lokasi |
| Kunci konten publik | `location` |
| Bentuk proto | Pesan lokasi (field 5): degreesLatitude 1 (double), degreesLongitude 2 (double), name 3, address 4, accuracyInMeters 7, contextInfo 17. Varian langsung: pesan lokasi langsung (field 18): lat 1, lon 2, accuracy 3, caption 6, contextInfo 17 |
| Aturan generate | Koordinat wajib finite dan dalam rentang bumi; live=true memilih varian langsung |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | — |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `location-basic` |

Vektor:

```json
{
  "name": "location-basic",
  "shape": "Lokasi",
  "bytes": "2a2209cdcccccccccc18c0115470784144b45a401a054d6f6e617322074a616b61727461",
  "notes": "Lokasi statis dengan nama dan alamat; koordinat ter-encode fixed64."
}
```

#### Lokasi (vektor langsung)

| Kolom | Isi |
|---|---|
| Nama bentuk | Lokasi (vektor langsung) |
| Kunci konten publik | `location` |
| Bentuk proto | Bentuk lokasi langsung field 18 |
| Aturan generate | live=true |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | — |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `location-live-basic` |

Vektor:

```json
{
  "name": "location-live-basic",
  "shape": "Lokasi (vektor langsung)",
  "bytes": "92012209d7a3703d0ad718c011a4703d0ad7b35a40180c320c536564616e67206a616c616e",
  "notes": "Lokasi langsung dengan akurasi dan caption."
}
```

#### Reaksi

| Kolom | Isi |
|---|---|
| Nama bentuk | Reaksi |
| Kunci konten publik | `reaction` |
| Bentuk proto | Pesan reaksi (field 46): key 1 (kunci pesan), text 2, senderTimestampMs 4 |
| Aturan generate | Kunci sasaran wajib lengkap (chat + id); text wajib tidak kosong |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak. Bukan pesan store penuh |
| Syarat kutipan dan sebutan | Kunci sasaran adalah referensi penuh, divalidasi bentuknya |
| Peringatan render | — |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `reaction-basic` |

Vektor:

```json
{
  "name": "reaction-basic",
  "shape": "Reaksi",
  "bytes": "f202480a390a1536323831313140732e77686174736170702e6e657410001a074d53474b455931221536323832323240732e77686174736170702e6e65741204f09f918d2080d095ffbc31",
  "notes": "Reaksi emoji atas kunci pesan lengkap."
}
```

#### Balasan tombol

| Kolom | Isi |
|---|---|
| Nama bentuk | Balasan tombol |
| Kunci konten publik | `buttonReply` |
| Bentuk proto | Pesan balasan tombol templat (field 29): selectedId 1, selectedDisplayText 2, contextInfo 3 |
| Aturan generate | selectedButtonId wajib tidak kosong |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | Balasan atas pesan tombol warisan |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `button-reply-basic` |

Vektor:

```json
{
  "name": "button-reply-basic",
  "shape": "Balasan tombol",
  "bytes": "ea010d0a0762746e2d79657312025961",
  "notes": "Balasan tombol dengan teks tampil."
}
```

#### Balasan daftar

| Kolom | Isi |
|---|---|
| Nama bentuk | Balasan daftar |
| Kunci konten publik | `listReply` |
| Bentuk proto | Pesan balasan daftar (field 39): title 1, listType 2 (=1), singleSelectReply 3 (selectedRowId 1), contextInfo 4, description 5 |
| Aturan generate | selectedRowId wajib tidak kosong |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | Balasan atas pesan daftar warisan |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `list-reply-basic` |

Vektor:

```json
{
  "name": "list-reply-basic",
  "shape": "Balasan daftar",
  "bytes": "ba02220a044d656e7510011a070a05726f772d312a0f50696c6968616e2070657274616d61",
  "notes": "Balasan daftar satu pilihan."
}
```

#### Undangan grup

| Kolom | Isi |
|---|---|
| Nama bentuk | Undangan grup |
| Kunci konten publik | `groupInvite` |
| Bentuk proto | Pesan undangan grup (field 28): groupJid 1, inviteCode 2, inviteExpiration 3, groupName 4, jpegThumbnail 5, caption 6, contextInfo 7 |
| Aturan generate | groupJid dan inviteCode wajib tidak kosong |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | — |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `group-invite-basic` |

Vektor:

```json
{
  "name": "group-invite-basic",
  "shape": "Undangan grup",
  "bytes": "e201320a0e31323033363330303140672e757312094162436445663132332209477275702053657275320a41796f20676162756e67",
  "notes": "Undangan grup dengan nama dan caption."
}
```

#### Semat

| Kolom | Isi |
|---|---|
| Nama bentuk | Semat |
| Kunci konten publik | `pin` |
| Bentuk proto | Pesan semat (field 63): key 1 (kunci pesan), type 2 (1=semat, 2=lepas), senderTimestampMs 3 |
| Aturan generate | type wajib pin|unpin; kunci sasaran wajib lengkap |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | Kunci sasaran referensi penuh |
| Peringatan render | — |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `pin-basic` |

Vektor:

```json
{
  "name": "pin-basic",
  "shape": "Semat",
  "bytes": "fa03440a390a1536323831313140732e77686174736170702e6e657410001a074d53474b455931221536323832323240732e77686174736170702e6e657410011880d095ffbc31",
  "notes": "Penyematan pesan sasaran."
}
```

#### Produk

| Kolom | Isi |
|---|---|
| Nama bentuk | Produk |
| Kunci konten publik | `product` |
| Bentuk proto | Pesan produk (field 30): product 1 (snapshot: productImage 1, productId 2, title 3, description 4, currencyCode 5, priceAmount1000 6, retailerId 7, url 8), businessOwnerJid 2, body 5, footer 6, contextInfo 17 |
| Aturan generate | productId dan title wajib tidak kosong; harga disanitasi non-negatif |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak. Katalog produk di luar bentuk ini |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | — |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `product-basic` |

Vektor:

```json
{
  "name": "product-basic",
  "shape": "Produk",
  "bytes": "f201490a2e120550524f44311a0a4b6f706920427562756b2208323530206772616d2a0349445230c0caba153a05746f6b6f312a0f53696c616b616e206469706573616e3206546f6b6f2041",
  "notes": "Produk katalog dengan harga (amount1000) dan badan/kaki."
}
```

#### Respons kaya AI

| Kolom | Isi |
|---|---|
| Nama bentuk | Respons kaya AI |
| Kunci konten publik | `aiRichResponse` |
| Bentuk proto | Pesan respons kaya AI (field 97): messageType 1 (=1 STANDARD), submessages 2 (sub: messageType 1 (=2 TEXT), messageText 3), contextInfo 4 |
| Aturan generate | text wajib tidak kosong; tepat satu sub-pesan teks pada permukaan v3 ini |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak; label AI adalah pengubah terpisah (lihat sub-entri pengubah) |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | Pembawa tag rich AI |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `ai-rich-basic` |

Vektor:

```json
{
  "name": "ai-rich-basic",
  "shape": "Respons kaya AI",
  "bytes": "8a06200801121c08021a1852696e676b6173616e20686173696c20756e74756b6d752e",
  "notes": "Respons kaya AI satu sub-pesan teks."
}
```

#### Pembangun primitif kaya (builder di atas Respons kaya AI)

| Kolom | Isi |
|---|---|
| Nama bentuk | Pembangun primitif kaya |
| Kunci konten publik | (bukan kunci konten baru) — fungsi pembangun `compileRichMessage` / `buildRichMessage` / `buildRichEdit` / `parseRichEdit` di lapisan layanan, menghasilkan kunci `aiRichResponse` yang sudah ada |
| Bentuk proto | Sama persis dengan Respons kaya AI (field 97): sub-pesan teks dapat berulang — primitif teks pertama menjadi sub-pesan utama, primitif teks berikutnya menjadi sub-pesan lanjutan dengan urutan terjaga. Alur edit: pesan protokol (field 12) berisi key pesan sasaran (field 1, tata letak key baku), type 14 (edit pesan, dari enum type protokol yang sama dengan type 11 berbagi nomor dan type 27 limit sharing), dan pesan hasil edit tertanam utuh (field 14) |
| Aturan generate | Daftar primitif 1..64 entri, divalidasi bentuknya per primitif di batas (string wajib tidak kosong, rentang sitasi/entitas adalah integer aman di dalam teks pemiliknya, angka disanitasi) — masukan rusak ditolak dengan error terstruktur `content/rich-*`, bukan throw mentah. Primitif yang BELUM punya bentuk sub-pesan tercatat di katalog ini (code, table, html, image, imageV2, hscroll, sources, tip, suggestions, footer, footerAction, serta faset sitasi dan entitas inline pada primitif teks) divalidasi penuh lalu dilaporkan per-primitif pada daftar `deferred` hasil — tidak di-encode dengan field karangan dan tidak dibuang senyap. Daftar tanpa satu pun primitif yang dapat di-encode ditolak terstruktur (`content/rich-no-encodable-primitive`) |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak. Keluaran pembangun adalah konten `aiRichResponse` biasa, sehingga jalur generate dan relay tetap satu fungsi encode/decode yang sama (paritas invarian D) |
| Syarat kutipan dan sebutan | contextInfo baku lewat bentuk `aiRichResponse` |
| Peringatan render | Primitif pada daftar `deferred` tidak terkirim sama sekali pada versi ini — pemanggil yang mengabaikan daftar `deferred` kehilangan primitif itu secara eksplisit, bukan secara senyap dari sisi library |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `rich-builder-text-basic`, `rich-builder-multi-text`, `rich-builder-edit-basic` |

Vektor:

```json
{
  "name": "rich-builder-text-basic",
  "shape": "Pembangun primitif kaya",
  "bytes": "8a06200801121c08021a1852696e676b6173616e20686173696c20756e74756b6d752e",
  "notes": "Satu primitif teks ('Ringkasan hasil untukmu.') terkompilasi menjadi byte yang identik dengan vektor ai-rich-basic: pembangun tidak menambah pembungkus apa pun di atas bentuk yang sudah ada."
}
```

```json
{
  "name": "rich-builder-multi-text",
  "shape": "Pembangun primitif kaya",
  "bytes": "8a06440801121508021a1150617261677261662070657274616d612e121308021a0f5061726167726166206b656475612e121408021a105061726167726166206b65746967612e",
  "notes": "Tiga primitif teks ('Paragraf pertama.', 'Paragraf kedua.', 'Paragraf ketiga.') menjadi tiga sub-pesan teks berurutan pada field 97; decode mengembalikan teks utama + additionalTexts dengan urutan yang sama."
}
```

```json
{
  "name": "rich-builder-edit-basic",
  "shape": "Pembangun primitif kaya",
  "bytes": "624b0a220a1536323831313140732e77686174736170702e6e657410011a074d53474b455931100e72238a06200801121c08021a1852696e676b6173616e20686173696c20756e74756b6d752e",
  "notes": "Edit tertunda atas key uji tetap (chat 628111@s.whatsapp.net, id MSGKEY1, fromMe true): pesan protokol type 14 dengan pesan kaya hasil edit tertanam utuh pada field 14 — byte tertanamnya persis vektor ai-rich-basic."
}
```

#### Berbagi nomor telepon

| Kolom | Isi |
|---|---|
| Nama bentuk | Berbagi nomor telepon |
| Kunci konten publik | `sharePhoneNumber` |
| Bentuk proto | Pesan protokol (field 12) dengan type 11 (berbagi nomor) |
| Aturan generate | Nilai bentuk adalah penanda true; tanpa muatan lain |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | — |
| Peringatan render | Berbagi nomor sendiri |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `share-phone-basic` |

Vektor:

```json
{
  "name": "share-phone-basic",
  "shape": "Berbagi nomor telepon",
  "bytes": "6202100b",
  "notes": "Bentuk penanda murni: protokol type 11."
}
```

#### Minta nomor telepon

| Kolom | Isi |
|---|---|
| Nama bentuk | Minta nomor telepon |
| Kunci konten publik | `requestPhoneNumber` |
| Bentuk proto | Pesan minta nomor (field 54): contextInfo 1 (kosong pada permukaan v3) |
| Aturan generate | Nilai bentuk adalah penanda true |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | — |
| Peringatan render | Meminta nomor peer |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `request-phone-basic` |

Vektor:

```json
{
  "name": "request-phone-basic",
  "shape": "Minta nomor telepon",
  "bytes": "b20300",
  "notes": "Bentuk penanda murni pada field 54."
}
```

#### Terusan

| Kolom | Isi |
|---|---|
| Nama bentuk | Terusan |
| Kunci konten publik | `forward` |
| Bentuk proto | Pembungkus: bentuk dalam apa adanya dengan contextInfo bentuk dalamnya distempel isForwarded 21/22 (forwardingScore 21, isForwarded 22); teks polos diteruskan lewat bentuk teks diperluas |
| Aturan generate | content wajib; score opsional non-negatif; bentuk dalam tanpa slot contextInfo yang dikenal tetap diteruskan lewat stempel pada bentuk pembawa konteks terdekat |
| Syarat relay | Node `<biz>`: mengikuti bentuk dalam. Stempel: mengikuti bentuk dalam |
| Syarat kutipan dan sebutan | Inilah pembawa penanda diteruskan; skor apa adanya, tidak dikarang |
| Peringatan render | — |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `forward-basic` |

Vektor:

```json
{
  "name": "forward-basic",
  "shape": "Terusan",
  "bytes": "32170a0c54657275736b616e20696e698a0106a80102b00101",
  "notes": "Terusan teks diperluas dengan skor 2; parse membuka pembungkus dan mengembalikan bentuk dalam + penanda forwarded."
}
```

#### Hapus

| Kolom | Isi |
|---|---|
| Nama bentuk | Hapus |
| Kunci konten publik | `delete` |
| Bentuk proto | Pesan protokol (field 12): key 1 (kunci pesan), type 2 (=0 REVOKE) |
| Aturan generate | Kunci sasaran wajib lengkap dan tervalidasi bentuk |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | Kunci sasaran referensi penuh |
| Peringatan render | — |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `delete-basic` |

Vektor:

```json
{
  "name": "delete-basic",
  "shape": "Hapus",
  "bytes": "623d0a390a1536323831313140732e77686174736170702e6e657410001a074d53474b455931221536323832323240732e77686174736170702e6e65741000",
  "notes": "Penghapusan atas kunci pesan lengkap."
}
```

#### Pengaturan pesan menghilang

| Kolom | Isi |
|---|---|
| Nama bentuk | Pengaturan pesan menghilang |
| Kunci konten publik | `disappearingSetting` |
| Bentuk proto | Pesan protokol (field 12): type 2 (=3 pengaturan ephemeral), ephemeralExpiration 4 (detik), ephemeralSettingTimestamp 5 |
| Aturan generate | expirationSeconds wajib non-negatif |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | — |
| Peringatan render | Durasi pesan sementara per chat |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `disappearing-setting-basic` |

Vektor:

```json
{
  "name": "disappearing-setting-basic",
  "shape": "Pengaturan pesan menghilang",
  "bytes": "620d10032080a3052880d095ffbc31",
  "notes": "Pengaturan 86400 detik dengan cap waktu."
}
```

#### Batas berbagi

| Kolom | Isi |
|---|---|
| Nama bentuk | Batas berbagi |
| Kunci konten publik | `limitSharing` |
| Bentuk proto | Pesan protokol (field 12): type 2 (=27), limitSharing 24 (sharingLimited 1, trigger 2, initiatedByMe 4) |
| Aturan generate | sharingLimited wajib boolean |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | — |
| Peringatan render | Pembatasan berbagi |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `limit-sharing-basic` |

Vektor:

```json
{
  "name": "limit-sharing-basic",
  "shape": "Batas berbagi",
  "bytes": "620b101bc20106080110012001",
  "notes": "Pembatasan aktif dengan trigger 1."
}
```

#### Stiker bersuara (sound sticker)

| Kolom | Isi |
|---|---|
| Nama bentuk | Stiker bersuara (sound sticker) |
| Kunci konten publik | `stickerAudio` |
| Bentuk proto | Pesan stiker (field 26) dengan audio bersarang pada field 26 bentuk stiker: audio (url 1, mimetype 2, fileSha256 3, fileLength 4, seconds 5, ptt 6, mediaKey 7, fileEncSha256 8, directPath 9, mediaKeyTimestamp 10); stiker ditandai isAnimated |
| Aturan generate | sticker dan audio wajib media lengkap; soundSha256 opsional wajib 64 hex bila ada (hash suara atas audio) |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo mengikuti bentuk stiker |
| Peringatan render | Hash suara pada WebP wajib pada jalur unggah media (di luar encoder ini) |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `sticker-audio-basic` |

Vektor:

```json
{
  "name": "sticker-audio-basic",
  "shape": "Stiker bersuara (sound sticker)",
  "bytes": "d201dc020a1e68747470733a2f2f63646e2e6578616d706c652e746573742f6d2f6162632a0a696d6167652f776562701220111111111111111111111111111111111111111111111111111111111111111148d209222033333333333333333333333333333333333333333333333333333333333333331a20222222222222222222222222222222222222222222222222222222222222222242062f6d2f6162635080e2cfaa066801d201b3010a1e68747470733a2f2f63646e2e6578616d706c652e746573742f6d2f6162631216617564696f2f6f67673b20636f646563733d6f7075731a20111111111111111111111111111111111111111111111111111111111111111120d2093a203333333333333333333333333333333333333333333333333333333333333333422022222222222222222222222222222222222222222222222222222222222222224a062f6d2f6162635080e2cfaa0628033001",
  "notes": "Stiker animasi + audio ptt bersarang, soundSha256 uji 64×a."
}
```

#### Paket stiker

| Kolom | Isi |
|---|---|
| Nama bentuk | Paket stiker |
| Kunci konten publik | `stickerPack` |
| Bentuk proto | Pesan paket stiker (field 86): stickerPackId 1, name 2, publisher 3, stickers 4 (fileName 1, isAnimated 2, emojis 3), fileLength 5, fileSha256 6, caption 10, contextInfo 11, packDescription 12 |
| Aturan generate | id/nama/penerbit wajib; stickers wajib tidak kosong |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | Paket datar beserta sampul sebagai varian unggahan |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `sticker-pack-basic` |

Vektor:

```json
{
  "name": "sticker-pack-basic",
  "shape": "Paket stiker",
  "bytes": "b2054a0a057061636b31120a50616b6574204c7563751a0841756e75436f726522110a0730312e7765627010011a04f09f988022090a0730322e77656270620d50616b65742070657274616d61",
  "notes": "Paket dua stiker, satu animasi dengan emoji."
}
```

#### Widget a2ui

| Kolom | Isi |
|---|---|
| Nama bentuk | Widget a2ui |
| Kunci konten publik | `a2ui` |
| Bentuk proto | Pesan interaktif (field 45) dengan blok widget pada field 8 bentuk interaktif (uuid 1, data 2, type 3, fallback 4); teks pengantar opsional pada body 2 |
| Aturan generate | data wajib string JSON tidak kosong; kartu kosong ditolak |
| Syarat relay | Node `<biz>`: **wajib**. Stempel `messageSecret`: **wajib** oleh fungsi pembangunan bersama |
| Syarat kutipan dan sebutan | contextInfo pada field 15 bentuk interaktif |
| Peringatan render | Satu keluarga risiko render dengan interaktif |
| Aturan pengalamatan | **Wajib bentuk PN penerima** (mewarisi 4.3) |
| Status vektor | Terverifikasi — vektor `a2ui-basic` |

Vektor:

```json
{
  "name": "a2ui-basic",
  "shape": "Widget a2ui",
  "bytes": "ea025112100a0e57696467657420756e74756b6d75423d0a06757569642d3112227b2274797065223a22696d5f61327569222c22636f6d706f6e656e7473223a5b5d7d1a07696d5f613275692206576964676574",
  "notes": "Widget dengan payload JSON, type, fallback, dan teks pengantar."
}
```

#### Tombol warisan

| Kolom | Isi |
|---|---|
| Nama bentuk | Tombol warisan |
| Kunci konten publik | `buttons` |
| Bentuk proto | Pesan tombol (field 42): contentText 6, footerText 7, contextInfo 8, buttons 9 (buttonId 1, buttonText 2 (displayText 1), type 3 (=1)), headerType 10 (=2) |
| Aturan generate | contentText wajib; buttons wajib larik tidak kosong berisi {buttonId, displayText} |
| Syarat relay | Node `<biz>`: **wajib** (keluarga interaktif). Stempel: **wajib** |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | Keluarga interaktif — risiko render sama |
| Aturan pengalamatan | **Wajib bentuk PN penerima** (keluarga interaktif) |
| Status vektor | Terverifikasi — vektor `buttons-basic` |

Vektor:

```json
{
  "name": "buttons-basic",
  "shape": "Tombol warisan",
  "bytes": "d2023a320d50696c6968206a61776162616e3a0843657061742079614a0e0a02623112060a045361747518014a0d0a02623212050a0344756118015002",
  "notes": "Dua tombol warisan."
}
```

#### Daftar warisan

| Kolom | Isi |
|---|---|
| Nama bentuk | Daftar warisan |
| Kunci konten publik | `list` |
| Bentuk proto | Pesan daftar (field 36): title 1, description 2, buttonText 3, listType 4 (=1), sections 5 (title 1, rows 2 (title 1, description 2, rowId 3)), footerText 7, contextInfo 8 |
| Aturan generate | title + buttonText wajib; sections wajib tidak kosong dan setiap section punya rows tidak kosong |
| Syarat relay | Node `<biz>`: **wajib** (keluarga interaktif). Stempel: **wajib** |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | Keluarga interaktif — risiko render sama |
| Aturan pengalamatan | **Wajib bentuk PN penerima** (keluarga interaktif) |
| Status vektor | Terverifikasi — vektor `list-basic` |

Vektor:

```json
{
  "name": "list-basic",
  "shape": "Daftar warisan",
  "bytes": "a202480a0b446166746172204d656e751a0442756b612001120a50696c6968206d656e752a250a055574616d61120a0a044e6173691a02723112100a034d6965120550656461731a027232",
  "notes": "Daftar satu section dua baris."
}
```

### 4.5 Sub-entri pengubah lintas bentuk

Pengubah bukan bentuk tersendiri; ketiganya diterapkan oleh fungsi pembangunan bersama dan dibuktikan vektornya di sini.

**Sekali lihat (viewOnce).** Pembungkus future-proof: pesan dalam pada field 1 pembungkus; varian V1 pada field pesan 37, V2 pada field 55, ekstensi V2 pada field 59. Media gambar/video juga punya penanda viewOnce bawaan bentuknya.

```json
{
  "name": "viewonce-v2-basic",
  "shape": "view-once modifier",
  "bytes": "ba03100a0e0a0c53656b616c69206c69686174",
  "notes": "ViewOnce V2 atas teks pendek tetap; parse membuka pembungkus dan menandai viewOnce=v2."
}
```

```json
{
  "name": "viewonce-v2ext-basic",
  "shape": "view-once modifier",
  "bytes": "da03100a0e0a0c53656b616c69206c69686174",
  "notes": "ViewOnce ekstensi V2 atas teks yang sama; field pembungkus 59."
}
```

**Label AI (aiLabel).** Kehadiran sub-pesan metadata bot (field 7) pada messageContextInfo (field pesan 35) menandai pesan sebagai keluaran AI/bot; parse melaporkan aiLabel=true.

```json
{
  "name": "ai-label-basic",
  "shape": "ai label modifier",
  "bytes": "0a0c44617269206173697374656e9a02023a00",
  "notes": "Teks dengan messageContextInfo berisi metadata bot kosong (penanda label AI)."
}
```

**Label layanan meta (secureMetaServiceLabel).** Bukan field proto: label ini memaksa syarat relay keluarga interaktif pada bentuk apa pun — node `<biz>` wajib pada stanza dan stempel `messageSecret` wajib oleh fungsi pembangunan bersama. Vektor di bawah adalah teks biasa yang dipaksa berlabel: stempel secret (nilai uji 0x42×32) tampak pada messageContextInfo.

```json
{
  "name": "secure-meta-label-basic",
  "shape": "secure meta service label modifier",
  "bytes": "0a0a4c6162656c206d6574619a02221a204242424242424242424242424242424242424242424242424242424242424242",
  "notes": "Teks terstempel messageSecret karena secureMetaServiceLabel; requiresBiz=true pada hasil buildOutgoing untuk vektor ini."
}
```

**Pesan distribusi kunci pengirim grup** (bentuk pendamping pipa grup, bukan bentuk katalog): pesan field 2 — groupId 1, distribution 2. Dibangun oleh `buildSenderKeyDistributionProto` dan dikirim sebelum ciphertext grup pertama.

```json
{
  "name": "distribution-basic",
  "shape": "sender key distribution",
  "bytes": "12150a0e31323033363330303140672e75731203070707",
  "notes": "Distribusi uji 3 byte untuk grup tetap; membuktikan field 2 + sub-fieldnya."
}
```

## 5. Tabel status seluruh bentuk

Sumber hitungan: inventaris permukaan 2.x mencatat ±31 bentuk konten. Nama di bawah adalah nama bentuk protokol generik dalam Bahasa Inggris; identifier lama yang mengandung kata terlarang tidak ditulis di pohon ini (lihat dokumen peta migrasi).

| # | Bentuk | Keluarga | Syarat relay khusus | Peringatan render / pengalamatan | Status entri |
|---|---|---|---|---|---|
| 1 | conversation text | teks | — | — | Terisi penuh (4.1) |
| 2 | extended text | teks | — | pembawa kutipan dan pratinjau tautan | Terisi penuh (4.2) |
| 3 | image | media | — | mengikuti mode chat | Terisi (4.4) — vektor `image-basic` |
| 4 | video | media | — | termasuk varian catatan video (ptv) | Terisi (4.4) — vektor `video-basic`, `video-ptv-basic` |
| 5 | audio | media | — | termasuk varian pesan suara (ptt) | Terisi (4.4) — vektor `audio-basic` |
| 6 | sticker | media | hash suara tambahan untuk varian bersuara | — | Terisi (4.4) — vektor `sticker-basic` |
| 7 | document | media | — | nama berkas dan mimetype wajib tervalidasi | Terisi (4.4) — vektor `document-basic` |
| 8 | event | terstruktur | — | agregasi respons peristiwa terpisah | Terisi (4.4) — vektor `event-basic` |
| 9 | poll creation | terstruktur | — | nilai kosong ditolak (daftar pilihan wajib tidak kosong) | Terisi (4.4) — vektor `poll-creation-basic` |
| 10 | poll vote | terstruktur | terenkripsi sesuai aturan polling | — | Terisi (4.4) — vektor `poll-vote-basic` |
| 11 | poll result | terstruktur | permukaan kirim dipulihkan di lini 2.x akhir | — | Terisi (4.4) — vektor `poll-result-basic` |
| 12 | album | media | — | kumpulan foto/video satu kiriman | Terisi (4.4) — vektor `album-basic` |
| 13 | contacts | terstruktur | — | kartu kontak tunggal dan larik | Terisi (4.4) — vektor `contacts-basic`, `contact-single-basic` |
| 14 | location | terstruktur | — | termasuk lokasi langsung (live) sebagai varian | Terisi (4.4) — vektor `location-basic`, `location-live-basic` |
| 15 | reaction | ringan | bukan pesan store penuh | kunci pesan sasaran wajib lengkap | Terisi (4.4) — vektor `reaction-basic` |
| 16 | button reply | balasan | — | balasan atas pesan tombol warisan | Terisi (4.4) — vektor `button-reply-basic` |
| 17 | list reply | balasan | — | balasan atas pesan daftar warisan | Terisi (4.4) — vektor `list-reply-basic` |
| 18 | group invite | terstruktur | — | kode undangan grup | Terisi (4.4) — vektor `group-invite-basic` |
| 19 | pin | ringan | — | menyematkan pesan sasaran | Terisi (4.4) — vektor `pin-basic` |
| 20 | product | bisnis | katalog | — | Terisi (4.4) — vektor `product-basic` |
| 21 | ai rich response | rich | label AI pada irisan pengubah | pembawa tag rich AI | Terisi (4.4) — vektor `ai-rich-basic` |
| 22 | share phone number | ringan | — | berbagi nomor sendiri | Terisi (4.4) — vektor `share-phone-basic` |
| 23 | request phone number | ringan | — | meminta nomor peer | Terisi (4.4) — vektor `request-phone-basic` |
| 24 | forward | pembungkus | mempertahankan contextInfo penerusan | skor penerusan apa adanya | Terisi (4.4) — vektor `forward-basic` |
| 25 | delete | operasi | — | kunci sasaran wajib lengkap dan tervalidasi bentuk | Terisi (4.4) — vektor `delete-basic` |
| 26 | disappearing messages setting | operasi chat | — | durasi pesan sementara per chat | Terisi (4.4) — vektor `disappearing-setting-basic` |
| 27 | limit sharing | operasi | — | pembatasan berbagi | Terisi (4.4) — vektor `limit-sharing-basic` |
| 28 | sticker audio (sound sticker) | media | hash suara pada WebP wajib | ditambahkan di lini 2.x akhir | Terisi (4.4) — vektor `sticker-audio-basic` |
| 29 | sticker pack | media | — | paket datar beserta sampul (cover) sebagai varian | Terisi (4.4) — vektor `sticker-pack-basic` |
| 30 | interactive (native flow, buttons, carousel) | rich | **node `<biz>` wajib + `messageSecret` wajib** | **tidak tampil pada alamat LID — wajib PN** | Terisi penuh (4.3) |
| 31 | a2ui widget | rich | **node `<biz>` wajib + `messageSecret` wajib** | **satu keluarga risiko render dengan interaktif — wajib PN sampai terbukti lain** | Terisi (4.4) — vektor `a2ui-basic`; syarat relay mewarisi 4.3 |

Pengubah lintas bentuk (bukan bentuk tersendiri, dicatat agar tidak hilang): pembungkus sekali-lihat (view-once, termasuk varian V2 dan ekstensinya), label AI, penanda layanan meta yang memaksa node `<biz>`, dan opsi interaktif-sebagai-templat. Setiap pengubah mendapat sub-entri pada entri bentuk yang dipengaruhinya saat Fase 2 mengisi katalog.

## 6. Gerbang katalog

- Cakupan katalog 100% bervektor sebelum rilis paritas dinyatakan.
- Probe tarball per tipe sesudah pengemasan, tanpa stub, untuk setiap tipe rich dan interaktif.
- Entri yang peringatan rendernya belum terbukti diberi status eksplisit "belum terverifikasi render", bukan dianggap aman.

## Hutang verifikasi

- Hex vektor emas untuk ketiga contoh (dan semua entri lain) adalah hutang Fase 1: diisi dari encoder v3 sendiri sesudah kernel codec lulus uji silang terhadap fakta wire di dokumen codec.
- Peringatan render dan aturan pengalamatan untuk bentuk selain interaktif/a2ui adalah hutang verifikasi Fase 2 per tipe lewat probe perangkat sungguhan.
- Nasib bentuk balasan warisan (button reply, list reply) pada klien layanan terkini — apakah masih di-render penuh — adalah hutang verifikasi Fase 2.
