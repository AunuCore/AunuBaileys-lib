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

Vektor atribusi status channel (D-1704-C addendum 2): teks polos yang membawa `channelStatusAttribution` ter-encode pada bentuk extended text (satu-satunya bentuk teks ber-`contextInfo`), dengan `featureEligibilities` pada field 49 (`canBeReshared` field 4 = true) dan satu `statusAttributions` pada field 65 (`type` field 1 = 9, tipe status newsletter). Atribusi hanya ter-encode bila diminta; tipe di luar domain enum tercatat (0..9) dan `canBeReshared` non-boolean ditolak terstruktur sebelum encode. Bentuk konten tanpa slot `contextInfo` menolak atribusi dengan nama, tidak membuangnya senyap.

```json
{
  "name": "channel-status-attribution-basic",
  "shape": "extended text with quoted message",
  "bytes": "32100a01788a010a8a030220018a04020809",
  "notes": "Masukan { text: 'x', channelStatusAttribution: { statusAttributions: [{ type: 9 }], featureEligibilities: { canBeReshared: true } } }. Byte contextInfo-nya persis 8a030220018a04020809 (field 49 berisi field 4 = 1; field 65 berisi field 1 = 9); decode mengembalikan atribusi yang sama dan re-encode menghasilkan byte identik. Kontrol tanpa atribusi tetap 0a0178 (teks percakapan polos, tanpa contextInfo)."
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
  "bytes": "1ab6010a1e68747470733a2f2f6d6d672e77686174736170702e6e65742f6d2f616263120a696d6167652f6a7065671a0b466f746f206b7563696e672220111111111111111111111111111111111111111111111111111111111111111128d209422033333333333333333333333333333333333333333333333333333333333333334a2022222222222222222222222222222222222222222222222222222222222222225a062f6d2f6162636080e2cfaa0630d80438a006",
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
  "bytes": "4ab7010a1e68747470733a2f2f6d6d672e77686174736170702e6e65742f6d2f6162631209766964656f2f6d70343a0b4b6c69702070656e64656b1a20111111111111111111111111111111111111111111111111111111111111111120d209322033333333333333333333333333333333333333333333333333333333333333335a2022222222222222222222222222222222222222222222222222222222222222226a062f6d2f6162637080e2cfaa06280c48d00550800a",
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
  "bytes": "9204a4010a1e68747470733a2f2f6d6d672e77686174736170702e6e65742f6d2f6162631209766964656f2f6d70341a20111111111111111111111111111111111111111111111111111111111111111120d209322033333333333333333333333333333333333333333333333333333333333333335a2022222222222222222222222222222222222222222222222222222222222222226a062f6d2f6162637080e2cfaa062805",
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
  "bytes": "42b3010a1e68747470733a2f2f6d6d672e77686174736170702e6e65742f6d2f6162631216617564696f2f6f67673b20636f646563733d6f7075731a20111111111111111111111111111111111111111111111111111111111111111120d2093a203333333333333333333333333333333333333333333333333333333333333333422022222222222222222222222222222222222222222222222222222222222222224a062f6d2f6162635080e2cfaa0628073001",
  "notes": "Audio ptt dengan durasi."
}
```

#### Media stiker

| Kolom | Isi |
|---|---|
| Nama bentuk | Media stiker |
| Kunci konten publik | `sticker` |
| Bentuk proto | Pesan stiker (field 26): url 1, fileSha256 2, fileEncSha256 3, mediaKey 4, mimetype 5, height 6, width 7, directPath 8, fileLength 9, mediaKeyTimestamp 10, isAnimated 13, contextInfo 17, isAvatar 19, isLottie 21, emojis 25 |
| Aturan generate | Media inti wajib seperti gambar; isLottie (D-1076-A) ditulis pada field 21 hanya bila true — nomor field tercatat pada skema protobuf referensi yang menjadi sumber cross-validation pohon (pesan stiker, `isLottie = 21`), perilaku donor 2.x menyalin flag masukan ke pesan stiker |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | — |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `sticker-basic` + `sticker-lottie` |

Vektor:

```json
{
  "name": "sticker-basic",
  "shape": "Media stiker",
  "bytes": "d201a9010a1e68747470733a2f2f6d6d672e77686174736170702e6e65742f6d2f6162632a0a696d6167652f776562701220111111111111111111111111111111111111111111111111111111111111111148d209222033333333333333333333333333333333333333333333333333333333333333331a20222222222222222222222222222222222222222222222222222222222222222242062f6d2f6162635080e2cfaa06308004388004",
  "notes": "Stiker WebP statis."
}
```

```json
{
  "name": "sticker-lottie",
  "shape": "Media stiker",
  "bytes": "d201ac010a1e68747470733a2f2f63646e2e6578616d706c652e746573742f6d2f6162632a0a696d6167652f776562701220111111111111111111111111111111111111111111111111111111111111111148d209222033333333333333333333333333333333333333333333333333333333333333331a20222222222222222222222222222222222222222222222222222222222222222242062f6d2f6162635080e2cfaa06308004388004a80101",
  "notes": "Seperti sticker-basic, ditambah isLottie field 21 = true (D-1076-A)."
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
  "bytes": "3ac0010a1e68747470733a2f2f6d6d672e77686174736170702e6e65742f6d2f616263120f6170706c69636174696f6e2f7064662220111111111111111111111111111111111111111111111111111111111111111128d2093a2033333333333333333333333333333333333333333333333333333333333333334a20222222222222222222222222222222222222222222222222222222222222222252062f6d2f6162635880e2cfaa061a074c61706f72616e3003420b6c61706f72616e2e706466",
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
| Bentuk proto | Pesan pembuatan poll V3 (field 64): encKey 1, name 2, options 3 (Option: optionName 1, optionHash 2 = hex SHA-256 nama opsi), selectableOptionsCount 4, contextInfo 5. Sisi TERIMA (HB-946): tata letak dalam yang sama tiba pada field luar V1 (49), V2 (60), V5 (111), dan V6 (119) dari klien lain — kelimanya di-parse sebagai `pollCreation`; generate tetap hanya V3 (field 64), sehingga paritas generate↔relay tetap satu fungsi (parse V1/V2/V5/V6 → relay menulis ulang sebagai V3) |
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
| Bentuk proto | Pesan respons kaya AI (field 97): messageType 1 (=1 STANDARD), submessages 2 (sub: messageType 1 (=2 TEXT), messageText 3, metadata per jenis — gridImage 2, image 4, code 5, table 6, dynamic 7, latex 8, map 9, contentItems 10), unifiedResponse 3 (data 1 = string JSON, gzipData 2 = byte), contextInfo 4 |
| Aturan generate | text wajib tidak kosong pada permukaan teks; permukaan `submessages` otoritatif bila dinyatakan (tiap sub wajib membawa tipe, teks tidak kosong, atau metadata; metadata adalah byte sub-pesan tercatatnya, 1..262144 byte, dipertahankan persis byte pada relay — bentuk dalam metadata tidak dikarang katalog ini); `additionalTexts` yang dinyatakan bersama `submessages` wajib mencerminkan teks turunan persis; `unifiedResponse.data` wajib JSON yang dapat di-parse (≤ 1000000 karakter), `gzipData` 1..1048576 byte, salah satu wajib ada (HB-1066) |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak; label AI adalah pengubah terpisah (lihat sub-entri pengubah) |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | Pembawa tag rich AI |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `ai-rich-basic`, `ai-rich-unified` |

Vektor:

```json
{
  "name": "ai-rich-basic",
  "shape": "Respons kaya AI",
  "bytes": "8a06200801121c08021a1852696e676b6173616e20686173696c20756e74756b6d752e",
  "notes": "Respons kaya AI satu sub-pesan teks."
}
```

```json
{
  "name": "ai-rich-unified",
  "shape": "Respons kaya AI",
  "bytes": "8a06380801120808021a0448616c6f120908052a0508011201781a1f0a1d7b2274797065223a2274657874222c2274657874223a2248616c6f227d",
  "notes": "Sub-pesan teks 'Halo' + sub-pesan code (messageType 5, metadata code field 5 berisi byte 0801120178) + unifiedResponse field 3 dengan data JSON field 1. Decode mengembalikan submessages utuh, teks turunan 'Halo', dan unifiedResponse.data persis; encode ulang menghasilkan byte yang sama (HB-1066)."
}
```

#### Kartu tag kaya AI (rich-tag-card, HB-604)

| Kolom | Isi |
|---|---|
| Nama bentuk | Kartu tag kaya AI |
| Kunci konten publik | `richTagCard` |
| Bentuk proto | Amplop bot-forwarded (field 104: sub-pesan future-proof, message 1) membungkus respons kaya AI (field 97) yang contextInfo-nya (field 4) berisi stempel forward: forwardingScore 21 = 1, isForwarded 22 = true, forwardedAiBotMessageInfo 56 (botJid 2), forwardOrigin 67 = 4 (META_AI). Tag berada di info konteks pesan LUAR (field 35) botMetadata 7: invokerJid 5, modelMetadata 10 (modelNameOverride 3), messageDisclaimerText 11, capabilityMetadata 13 (capabilities 1, varint terpaket), botResponseId 26, promptTemplateMetadata 47 (promptKey 1). Respons kaya dalam juga dapat membawa unifiedResponse 3 (data 1, gzipData 2) dan metadata sub-pesan per jenis (gridImage 2, image 4, code 5, table 6, dynamic 7, latex 8, map 9, contentItems 10) |
| Aturan generate | `text` tidak kosong atau `submessages` tidak kosong wajib ada (sub boleh membawa metadata per jenis sebagai byte sub-pesan tercatatnya); modelNameOverride string tidak kosong; invokerJid string alamat; caps adalah nama enum kapabilitas bot tercatat (nilai 0–100, tabel `BOT_CAPABILITY_TYPES`; 91–100 ditambahkan HB-1087) atau angka integer ≥ 0 — nama yang tidak dikenal DITOLAK terstruktur, tidak pernah dibuang diam-diam; botJid bawaan `0@bot`; messageDisclaimerText string ≤ 4096 karakter (string kosong adalah nilai tercatat yang sah — amplop tercatat menstempelnya); botResponseId dan promptKey string identifier tidak kosong ≤ 256 karakter tanpa whitespace/kontrol/bidi (HB-1065/HB-1067/HB-1068); unifiedResponse mengikuti aturan Respons kaya AI (HB-1066) |
| Syarat relay | Node `<biz>`: tidak. Stempel messageSecret: WAJIB — jalur bangun bersama selalu menstempel (dihasilkan bila pemanggil tidak memasok), dan relay mempertahankan stempel serta tag secara utuh (paritas HB-502; implementasi tercatat lain dari kartu ini diketahui tidak menstempel) |
| Syarat kutipan dan sebutan | Bentuk tercatat tidak membawa contextInfo kutipan/sebutan |
| Peringatan render | Rendering di chat @lid adalah item uji-live yang TERTUNDA — belum terbukti dan belum terbantahkan |
| Aturan pengalamatan | Agnostik alamat — BUKAN kind PN-only. Kriteria keanggotaan set PN-only adalah "terbukti rusak di bawah LID" (keluarga native-flow, HB-501); kartu ini keluarga bot-forwarded, bukan native-flow, tidak ada bukti kegagalan LID, dan semua implementasi tercatat memperlakukannya agnostik alamat (keputusan HB-604) |
| Status vektor | Terverifikasi — vektor `rich-tag-card-basic`, `rich-tag-card-botmeta` |

Vektor:

```json
{
  "name": "rich-tag-card-basic",
  "shape": "Kartu tag kaya AI",
  "bytes": "c206260a248a06210801120808021a0448616c6f2213a80101b00101c2030712053040626f749804049a022e3a2c2a163632383132383140732e77686174736170702e6e6574520c1a0a41756e75436f72652d316a040a020607",
  "notes": "Kartu teks 'Halo', modelNameOverride 'AunuCore-1', invokerJid '6281281@s.whatsapp.net', caps RICH_RESPONSE_TABLE (6) + RICH_RESPONSE_CODE (7). Diturunkan dari encode referensi bentuk tercatat (encoder proto referensi menghasilkan byte yang sama persis dengan urutan field tingkat-atas 35 lalu 104; vektor ini memakai urutan kanonik pohon: konten dulu, info konteks terakhir — kedua urutan ter-parse menjadi kartu yang sama, terbukti di tes)."
}
```

```json
{
  "name": "rich-tag-card-botmeta",
  "shape": "Kartu tag kaya AI",
  "bytes": "c206260a248a06210801120808021a0448616c6f2213a80101b00101c2030712053040626f749804049a02613a5f2a163632383132383140732e77686174736170702e6e6574520c1a0a41756e75436f72652d315a00d2012433663963316532612d303030302d343030302d383030302d303030303030303030303031fa020d0a0b6772656574696e672d7631",
  "notes": "Kartu teks 'Halo' dengan botMetadata lengkap: invokerJid 5, modelNameOverride 10.3, messageDisclaimerText 11 = '' (5a00 — stempel kosong tercatat), botResponseId 26 = '3f9c1e2a-0000-4000-8000-000000000001', promptTemplateMetadata 47 (tag fa02) dengan promptKey 1 = 'greeting-v1'. Decode mengembalikan kelima field tag persis (HB-1065/HB-1067/HB-1068)."
}
```

#### Pembangun primitif kaya (builder di atas Respons kaya AI)

| Kolom | Isi |
|---|---|
| Nama bentuk | Pembangun primitif kaya |
| Kunci konten publik | (bukan kunci konten baru) — fungsi pembangun `compileRichMessage` / `buildRichMessage` / `buildRichEdit` / `parseRichEdit` di lapisan layanan, menghasilkan kunci `aiRichResponse` yang sudah ada |
| Bentuk proto | Sama persis dengan Respons kaya AI (field 97): sub-pesan teks dapat berulang — primitif teks pertama menjadi sub-pesan utama, primitif teks berikutnya menjadi sub-pesan lanjutan dengan urutan terjaga. Alur edit: pesan protokol (field 12) berisi key pesan sasaran (field 1, tata letak key baku), type 14 (edit pesan, dari enum type protokol yang sama dengan type 11 berbagi nomor dan type 27 limit sharing), dan pesan hasil edit tertanam utuh (field 14) |
| Aturan generate | Daftar primitif 1..64 entri, divalidasi bentuknya per primitif di batas (string wajib tidak kosong, rentang sitasi/entitas adalah integer aman di dalam teks pemiliknya, angka disanitasi) — masukan rusak ditolak dengan error terstruktur `content/rich-*`, bukan throw mentah. Keluarga widget 3P (HB-1066 addendum 1) ter-encode sebagai muatan JSON unified-response: faset widgetHeader (GenAI3PExtWidgetStandardHeader), widgetCalendar (GenAI3PExtCalendarEventList dengan events + cta berlabel-saja), widgetCta (GenAI3PExtWidgetCTA dengan kind/state), dan widgetToast (GenAI3PExtWidgetToast) berkelompok di bawah view model GenAISingleLayoutViewModel, GenAIHScrollLayoutViewModel, atau GenAIActionRowLayoutViewModel; satu grup membawa paling banyak satu faset per jenis, dan CTA ber-kind/state adalah faset widgetCta mandiri sedangkan CTA berlabel-saja adalah ctaLabel kalender. Primitif yang BELUM punya bentuk sub-pesan tercatat di katalog ini (code, table, html, image, imageV2, hscroll, sources, tip, suggestions, footer, footerAction, serta faset sitasi dan entitas inline pada primitif teks) divalidasi penuh lalu dilaporkan per-primitif pada daftar `deferred` hasil — tidak di-encode dengan field karangan dan tidak dibuang senyap. Daftar tanpa satu pun primitif yang dapat di-encode ditolak terstruktur (`content/rich-no-encodable-primitive`) |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak. Keluaran pembangun adalah konten `aiRichResponse` biasa, sehingga jalur generate dan relay tetap satu fungsi encode/decode yang sama (paritas invarian D) |
| Syarat kutipan dan sebutan | contextInfo baku lewat bentuk `aiRichResponse` |
| Peringatan render | Primitif pada daftar `deferred` tidak terkirim sama sekali pada versi ini — pemanggil yang mengabaikan daftar `deferred` kehilangan primitif itu secara eksplisit, bukan secara senyap dari sisi library |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `rich-builder-text-basic`, `rich-builder-multi-text`, `rich-builder-edit-basic`, `rich-builder-3p-widget-basic` |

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

```json
{
  "name": "rich-builder-3p-widget-basic",
  "shape": "Pembangun primitif kaya",
  "bytes": "8a06d5030801120d08021a0952696e676b6173616e1ac1030abe037b22766965774d6f64656c73223a5b7b2274797065223a2247656e414953696e676c654c61796f7574566965774d6f64656c222c227072696d697469766573223a5b7b2274797065223a2247656e414933504578745769646765745072696d6974697665222c22686561646572223a7b2274797065223a2247656e414933504578745769646765745374616e64617264486561646572222c227469746c65223a224a616477616c2070656b616e20696e69222c227375627469746c65223a2241756e75436f7265227d2c22746f617374223a7b2274797065223a2247656e41493350457874576964676574546f617374222c2274657874223a2254657273696d70616e227d2c22626f6479223a7b2274797065223a2247656e4149335045787443616c656e6461724576656e744c697374222c226576656e7473223a5b7b227469746c65223a2252696c697320332e302e3236222c2273746172744d73223a313730303030303030303030302c22656e644d73223a313730303030333630303030307d5d2c22637461223a7b2274797065223a2247656e41493350457874576964676574435441222c226c6162656c223a22496b7574227d7d7d5d7d5d7d",
  "notes": "Satu primitif teks ('Ringkasan') plus faset widget berurutan (header 'Jadwal pekan ini'/'AunuCore', kalender satu event 'Rilis 3.0.26' 1700000000000..1700003600000 dengan ctaLabel 'Ikut', toast 'Tersimpan') terkompilasi menjadi satu GenAISingleLayoutViewModel berisi satu GenAI3PExtWidgetPrimitive pada muatan unified-response; decode proto mengembalikan data JSON yang sama persis dan parseRich3pWidgetData mengembalikan ketiga fasetnya (HB-1066 addendum 1)."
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
| Bentuk proto | Pesan stiker (field 26) dengan audio bersarang pada field 26 bentuk stiker: audio (url 1, mimetype 2, fileSha256 3, fileLength 4, seconds 5, ptt 6, mediaKey 7, fileEncSha256 8, directPath 9, mediaKeyTimestamp 10, waveform 19); fakta stiker ditulis apa adanya (height 6, width 7, isAnimated 13 hanya bila true, isAvatar 19, isLottie 21, emojis 25) |
| Aturan generate | sticker dan audio wajib media lengkap; soundSha256 opsional wajib 64 hex bila ada (hash suara atas audio) |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak |
| Syarat kutipan dan sebutan | contextInfo mengikuti bentuk stiker |
| Peringatan render | Hash suara pada WebP wajib pada jalur unggah media (di luar encoder ini) |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `sticker-audio-basic` + `sticker-audio-mentioned-basic` |

Vektor:

```json
{
  "name": "sticker-audio-basic",
  "shape": "Stiker bersuara (sound sticker)",
  "bytes": "d201da020a1e68747470733a2f2f6d6d672e77686174736170702e6e65742f6d2f6162632a0a696d6167652f776562701220111111111111111111111111111111111111111111111111111111111111111148d209222033333333333333333333333333333333333333333333333333333333333333331a20222222222222222222222222222222222222222222222222222222222222222242062f6d2f6162635080e2cfaa06d201b3010a1e68747470733a2f2f6d6d672e77686174736170702e6e65742f6d2f6162631216617564696f2f6f67673b20636f646563733d6f7075731a20111111111111111111111111111111111111111111111111111111111111111120d2093a203333333333333333333333333333333333333333333333333333333333333333422022222222222222222222222222222222222222222222222222222222222222224a062f6d2f6162635080e2cfaa0628033001",
  "notes": "Stiker statis (isAnimated tidak ditulis) + audio ptt bersarang, soundSha256 uji 64×a."
}
```

```json
{
  "name": "sticker-audio-mentioned-basic",
  "shape": "Stiker bersuara (sound sticker)",
  "bytes": "d201f4020a1e68747470733a2f2f6d6d672e77686174736170702e6e65742f6d2f6162632a0a696d6167652f776562701220111111111111111111111111111111111111111111111111111111111111111148d209222033333333333333333333333333333333333333333333333333333333333333331a20222222222222222222222222222222222222222222222222222222222222222242062f6d2f6162635080e2cfaa068a01177a1536323833333340732e77686174736170702e6e6574d201b3010a1e68747470733a2f2f6d6d672e77686174736170702e6e65742f6d2f6162631216617564696f2f6f67673b20636f646563733d6f7075731a20111111111111111111111111111111111111111111111111111111111111111120d2093a203333333333333333333333333333333333333333333333333333333333333333422022222222222222222222222222222222222222222222222222222222222222224a062f6d2f6162635080e2cfaa0628033001",
  "notes": "Seperti sticker-audio-basic, ditambah contextInfo field 17 pada stiker dengan satu sebutan (628333@s.whatsapp.net) — contextInfo mengikuti bentuk stiker."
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

#### Metadata paket pada EXIF WebP (D-1100-A)

| Kolom | Isi |
|---|---|
| Nama bentuk | Metadata paket stiker pada EXIF WebP (sticker EXIF) |
| Kunci konten publik | (bukan kunci konten — permukaan byte WebP; modul `src/services/sticker-exif.ts`, helper kirim `src/services/sticker.ts`) |
| Bentuk byte | Chunk `EXIF` pada kontainer RIFF/WebP; payload = header TIFF little-endian dengan satu entri IFD (tag 0x5741, tipe 7) yang nilainya dokumen JSON, disimpan tepat sesudah IFD pada offset 26. Kunci dokumen tercatat: `sticker-pack-id`, `sticker-pack-name`, `sticker-pack-publisher`, `emojis` (array string) — fakta donor lini 2.x (modul sticker-exif donor); kunci `sound-sha256` berbagi payload yang sama (lihat Stiker bersuara) |
| Aturan generate | Hanya kunci tercatat yang ditulis, dalam urutan tercatat; minimal satu field hadir. Penulisan mengganti chunk EXIF lama, menyetel flag EXIF VP8X (0x08) — header VP8X disintesis untuk berkas VP8/VP8L polos — dan membangun ulang ukuran RIFF; idempoten. `soundSha256` bila hadir wajib 64 hex dan dinormalkan huruf kecil |
| Syarat relay | — (metadata hidup di dalam byte media, bukan di proto) |
| Syarat kutipan dan sebutan | — |
| Peringatan render | Sisi terima: reader EXIF tidak pernah melempar — EXIF absen/rusak/tanpa kunci tercatat terbaca sebagai tidak ada metadata; field bertipe salah dibuang per field. `sound-sha256` sisi terima dimunculkan reader yang sama (`readSoundSha256FromWebP`) |
| Aturan pengalamatan | — |
| Status vektor | Terverifikasi — vektor `sticker-exif-pack` (payload EXIF untuk packId `pack1`, nama `Pack One`, penerbit `Publisher`, emojis `[😀]`) |

Vektor (byte chunk EXIF, bukan proto):

```json
{
  "name": "sticker-exif-pack",
  "shape": "Metadata paket pada EXIF WebP (D-1100-A)",
  "bytes": "49492a0008000000010041570700710000001a000000000000007b22737469636b65722d7061636b2d6964223a227061636b31222c22737469636b65722d7061636b2d6e616d65223a225061636b204f6e65222c22737469636b65722d7061636b2d7075626c6973686572223a225075626c6973686572222c22656d6f6a6973223a5b22f09f9880225d7d",
  "notes": "Header TIFF 'II' + satu entri 0x5741 tipe 7, panjang payload 113, offset nilai 26; JSON: {\"sticker-pack-id\":\"pack1\",\"sticker-pack-name\":\"Pack One\",\"sticker-pack-publisher\":\"Publisher\",\"emojis\":[\"😀\"]}."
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

**Rekonsiliasi sebutan PN↔LID saat kirim (FIX303-EXT F1).** Pengubah lintas bentuk yang diterapkan fungsi pembangunan bersama sebelum encode, bila pemanggil memasok `MentionReconciler` (pilihan `mentionReconciler` pada `buildOutgoing`): daftar sebutan dan `@digit` pada teks bentuk yang membawanya ditulis ulang ke satu bentuk yang dipilih — `pn` (baku), `lid`, atau `keep` (tidak disentuh). Pemetaan berasal dari `IdentityMap` yang sudah ada; orang yang bentuk alternya tidak dikenal dipertahankan apa adanya (fail-open, kirim tetap jalan). `@digit` tanpa daftar eksplisit menjadi sebutan otomatis dengan tebakan berdasarkan panjang digit (≥14 digit → LID, kurang → PN); bila daftar eksplisit ada, `@digit` orang tak dikenal dibiarkan. Bila pemetaan belum lengkap untuk chat grup dan pemanggil memasok penyegar partisipan, grup disegar paling banyak sekali per 10 menit lalu penulisan diulang. Teks biasa `{ text }` tidak membawa daftar sebutan sehingga tidak disentuh. Relay mempertahankan sebutan apa adanya.

```json
{
  "name": "mention-reconciled-pn",
  "shape": "mention reconciliation modifier",
  "bytes": "32280a0c48616c6f20403632383333338a01177a1536323833333340732e77686174736170702e6e6574",
  "notes": "Hasil rekonsiliasi: sebutan LID 111222333@lid dan teks @111222333 ditulis ulang ke bentuk PN 628333@s.whatsapp.net / @628333; membuktikan daftar sebutan dan teks selaras ke satu bentuk."
}
```

**Konversi warisan→native-flow saat kirim (FIX303-EXT F2).** Pengubah lintas bentuk yang diterapkan fungsi pembangunan bersama sebelum encode, bila pemanggil meminta konversi (`legacyInteractive: false` pada `buildOutgoing`): bentuk tombol warisan menjadi kartu interaktif dengan tombol `quick_reply` (`paramsJson` `{"display_text":...,"id":...}` per tombol), bentuk daftar warisan menjadi kartu interaktif dengan satu tombol `single_select` (`paramsJson` `{"title":<buttonText>,"sections":[{"title":...,"highlight_label":"","rows":[{"header":"","title":...,"description":...,"id":<rowId>}]}]}`); judul, isi, kaki, dan sebutan/kutipan dibawa serta. `legacyInteractive: true` mempertahankan bentuk warisan; relay selalu mempertahankan bentuk warisan kecuali diminta lain; pembangun (`ButtonV2Builder`) tetap membangun bentuk warisan yang didokumentasikannya dan konversi terjadi di jalur kirim. Bentuk template tidak punya bentuk masukan v3 sehingga tidak ada yang dikonversi untuknya.

```json
{
  "name": "legacy-buttons-native",
  "shape": "legacy to native-flow conversion modifier",
  "bytes": "ea028401120f0a0d50696c6968206a61776162616e1a0a0a08436570617420796132650a300a0b717569636b5f7265706c7912217b22646973706c61795f74657874223a2253617475222c226964223a226231227d0a2f0a0b717569636b5f7265706c7912207b22646973706c61795f74657874223a22447561222c226964223a226232227d1801",
  "notes": "Hasil konversi tombol warisan buttons-basic: dua tombol balasan menjadi dua tombol quick_reply natif; isi dan kaki dibawa serta."
}
```

```json
{
  "name": "legacy-list-native",
  "shape": "legacy to native-flow conversion modifier",
  "bytes": "ea02f8010a0d0a0b446166746172204d656e75120c0a0a50696c6968206d656e7532d8010ad3010a0d73696e676c655f73656c65637412c1017b227469746c65223a2242756b61222c2273656374696f6e73223a5b7b227469746c65223a225574616d61222c22686967686c696768745f6c6162656c223a22222c22726f7773223a5b7b22686561646572223a22222c227469746c65223a224e617369222c226465736372697074696f6e223a22222c226964223a227231227d2c7b22686561646572223a22222c227469746c65223a224d6965222c226465736372697074696f6e223a225065646173222c226964223a227232227d5d7d5d7d1801",
  "notes": "Hasil konversi daftar warisan list-basic: satu section dua baris menjadi satu tombol single_select natif; judul dan isi dibawa serta."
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


---

# Phase 2 feature-delta entries (fix-all session, post-3.0.1)

Merged by the coordinator from `spec/catalog-fragments/` after the Phase 2 gate. Each fragment was written before its implementation (invariant D); DEFERRED entries record the missing recorded shape instead of a fabricated vector.

<!-- begin fragment p2-auth-proto -->
# Fragmen katalog Fase 2 — auth-state + proto history-sync (worker p2-auth-proto)

Fragmen ini ditulis SEBELUM implementasi (invarian D) dan digabungkan
koordinator ke dokumen katalog utama. Worker tidak mengedit
`spec/content-catalog.md` langsung.

Sumber fakta: `recon-1481.md` bagian D-1481-A dan D-1481-H (nama-nama
tercatat di sana adalah satu-satunya fakta permukaan yang dipakai di
bawah; tidak ada bentuk lain yang dikarang).

## Bagian A — D-1481-A: backend auth-state

Auth-state di v3 adalah pasangan kontrak yang sudah ada di pohon:
`CredsStore` (+ `PairingWindowStore`) dari `src/kernel/session/creds.ts`
dan `SignalStore` dari `src/signal/signal-store.ts`. Backend baru tidak
menemukan kontrak baru untuk keduanya; backend menyediakan SATU
penyimpanan kunci→nilai string (`AuthKeyValueStore`, lihat
`src/store/auth-state.ts`), dan adapter generik
`makeAuthStateFromStore(store, options?)` memetakan kedua kontrak di
atasnya dengan awalan namespace (`<namespace>:`), sehingga:

- creds tersimpan sebagai satu nilai JSON di kunci `creds` (byte
  ter-encode base64; decode WAJIB lewat `normalizeCredentials` — titik
  normalisasi tunggal pohon — jadi file/baris korup gagal terstruktur,
  bukan menjadi material kunci yang salah tafsir);
- jendela pairing di kunci `pairing-window` (JSON `{attempts,
  windowStartedAt}`, divalidasi bentuknya di batas);
- kunci-kunci signal di kunci `identity`, `registration-id`,
  `pre-key:<id>`, `signed-pre-key:<id>`, `pre-key-high-water`,
  `session:<address>`, `peer-identity:<identifier>`,
  `sender-key:<stateKey>` (byte ter-encode base64 di dalam JSON;
  string sesi engine disimpan apa adanya karena kontrak SignalStore
  memang string buram).

| Backend (nama tercatat) | Factory v3 | Mekanisme | Driver |
|---|---|---|---|
| `use-single-file-auth-state` | `useSingleFileAuthState(path)` | Satu file JSON `{versi, entries}` untuk seluruh namespace; tulis atomik: tulis file sementara di direktori yang sama lalu `rename` (pola atomik kontrak CredsStore pohon); baca ulang dari disk setiap instans baru; file korup / bentuk salah → error terstruktur `auth-state/corrupt-file` | Tidak ada — murni `node:fs` in-tree |
| `use-sqlite-auth-state` | `useSqliteAuthState(client, options?)` | Tabel `auth_state(k TEXT PRIMARY KEY, v TEXT)`; upsert `ON CONFLICT(k) DO UPDATE` | Host menyuntikkan klien SQL minimal (`SqlAuthClient`: `execute`/`query`); TIDAK ada dependensi keras baru |
| `use-mysql-auth-state` | `useMysqlAuthState(client, options?)` | Tabel sama; upsert `ON DUPLICATE KEY UPDATE` | Sama seperti sqlite |
| `use-postgres-auth-state` | `usePostgresAuthState(client, options?)` | Tabel sama; placeholder `$1..$n`; upsert `ON CONFLICT(k) DO UPDATE` | Sama seperti sqlite |
| `use-mongo-auth-state` | `useMongoAuthState(collection, options?)` | Dokumen `{_id: kunci, value: string}`; upsert `updateOne(..., {upsert:true})` | Host menyuntikkan koleksi minimal (`MongoAuthCollection`: `findOne`/`updateOne`/`deleteOne`/`find`) |
| `use-redis-auth-state` | `useRedisAuthState(client, options?)` | Satu kunci redis per entri, diawali awalan backend yang dapat dikonfigurasi (`keyPrefix`, bawaan `auth:`); daftar via `keys(<prefix>*)` | Host menyuntikkan klien minimal (`RedisAuthClient`: `get`/`set`/`del`/`keys`) |
| `auth-store` | `makeAuthStateFromStore(store, options?)` | Adapter generik di atas `AuthKeyValueStore` mana pun (termasuk backend di atas dan `MemoryAuthKeyValueStore` in-tree) | — |

Aturan bersama:

- Opsi `namespace` (bawaan `default`): string 1–64 karakter dari
  `[A-Za-z0-9._-]`; di luar itu → `ConfigError`. Dua namespace pada
  penyimpanan yang sama terisolasi penuh (diuji).
- Opsi `table` untuk backend SQL: identifier sederhana
  `[A-Za-z_][A-Za-z0-9_]*`, maks 64 (diinterpolasi ke SQL, jadi
  divalidasi ketat, tidak pernah dari input bebas).
- Semua kegagalan data (JSON korup, bentuk record salah, angka di luar
  rentang) → `KernelError` berkode `auth-state/*`; kegagalan driver
  diteruskan apa adanya dari host (bukan ditelan).
- Tidak ada state singleton modul, tidak ada timer/listener: backend
  file menserialkan tulisannya dengan rantai promise internal milik
  instans; `dispose()` pada hasil factory menandai instans tertutup
  (operasi berikutnya gagal terstruktur `auth-state/closed`).

### Kebutuhan driver (untuk NOTICE — koordinator menggabungkan)

Pohon punya pola NOTICE (berkas `NOTICE` di akar). Worker tidak
mengeditnya; entri yang perlu ditambahkan koordinator:

> Backend auth-state eksternal (sqlite/mysql/postgres/mongo/redis)
> tidak menambah dependensi runtime apa pun: host menyuntikkan klien
> driver minimal sesuai interface di `src/store/auth-state.ts`, dan
> lisensi driver pilihan host adalah tanggung jawab host. Backend
> single-file hanya memakai `node:fs`.

Catatan cakupan: satu factory terekam lain pada D-1481-A (backend
basis-data tertanam bernama khusus pada catatan recon) TIDAK termasuk
enam backend yang ditugaskan pada fase ini → DEFERRED (lihat laporan
worker); tidak diimplementasikan di sini dan namanya tidak ditulis di
pohon sesuai aturan kebersihan clean-room.

## Bagian H — D-1481-H: proto history-sync — DEFERRED (bentuk wire tak tercatat)

Nama-nama tercatat persis di recon-1481 untuk D-1481-H:

- Tipe pesan: `RecoverableHistoryConversation`
- Field history-sync: `historyChatId`, `groupHistoryToggleMode`,
  `omittedConversationsProvided`, `supportOmittedConversationIndex`,
  `knownEpoch`, `mutationNames`, `refreshSupported`,
  `isCtwaMessageReceived`, `webviewInteraction`, `transcript`

Status: **DEFERRED untuk seluruh bentuk wire-nya.** Recon hanya
mencatat NAMA; tidak ada nomor field, tipe wire, pesan induk, maupun
semantik nilai untuk satu pun nama di atas, dan tidak ada catatan lain
di pohon (`src/`, `spec/`) yang mengisinya. Mengarang nomor field akan
membuat vektor emas bohong dan byte yang tidak dikenali server —
dilarang oleh aturan fase ini. Karena itu:

- TIDAK ada entri bentuk proto baru, TIDAK ada vektor emas untuk
  D-1481-H pada fragmen ini.
- Yang diimplementasikan hanya register nama tercatat +
  penjaga terstruktur di `src/services/history-sync.ts`
  (`HISTORY_SYNC_RECORDED_MESSAGE_TYPES`,
  `HISTORY_SYNC_RECORDED_FIELDS`,
  `assertHistorySyncWireShapeKnown()`): pemanggil yang meminta
  encode/decode bentuk ini mendapat error terstruktur
  `content/history-sync-wire-shape-deferred`, bukan byte karangan dan
  bukan stub senyap.
- Syarat membuka deferred ini: catatan protokol yang memuat, per nama,
  pesan induk + nomor field + tipe wire (+ semantik enum untuk
  `groupHistoryToggleMode`). Setelah itu entri katalog + vektor emas
  ditulis dulu, baru encoder/decoder ditambahkan mengikuti pola
  `src/services/message-proto.ts`.

**D-1481-H (lanjutan — permukaan lokal on-demand, 3.0.2 FASE C):**
Tercatat nama tipe induk `PeerDataOperationRequestType`, nama anggota
`HISTORY_SYNC_ON_DEMAND`, nama field request
`historySyncOnDemandRequest`, dan enam nama field: `chatJid`,
`onDemandMsgCount`, `accountLid`, `oldestMsgId`,
`oldestMsgTimestampMs`, `oldestMsgFromMe`. Nilai numerik anggota,
nomor field, dan tipe wire TIDAK tercatat. Permukaan lokal di
`src/services/history-sync.ts`: registri nama beku
`HISTORY_SYNC_ON_DEMAND_REGISTRY` + pembangun deskriptor tervalidasi
`buildHistorySyncOnDemandRequest` (penolakan terstruktur
`content/invalid-history-sync-on-demand-request`; batas
`onDemandMsgCount` 1..100 adalah pilihan lokal, bukan fakta wire).
Langkah byte-encoding `encodeHistorySyncOnDemandRequest` selalu
menolak dengan `content/history-sync-on-demand-wire-unrecorded`
sampai nilai anggota/nomor field tercatat. Regresi:
`test/fix302c-history-sync.test.mjs`.

<!-- end fragment p2-auth-proto -->

<!-- begin fragment p2-scheduled -->
# Fragmen Katalog Fase 2 — Pesan Terjadwal (D-1481-B) + Status Newsletter (D-1481-C)

Fragmen ini adalah entri katalog untuk delta D-1481-B dan D-1481-C
sesuai aturan Fase 2: entri + vektor ditulis SEBELUM implementasi, dan
koordinator menggabungkannya ke `spec/content-catalog.md`. Jangan
mengedit content-catalog.md dari fragmen ini.

## Kejujuran bentuk (wajib dibaca sebelum memakai entri ini)

Fakta yang tercatat untuk kedua delta ini (dokumen recon run-1481)
adalah: nama permukaan, algoritma enkripsi kunci pengungkap
(AES-256-GCM, kunci 32 byte), batas-batas (cap 30/chat, maks 1 media,
jendela 600 detik–14 hari untuk chat, 600 detik–30 hari untuk
newsletter, NACK 419), dan nama pembangun node status newsletter.
Bentuk wire persis stanza terjadwal dan stanza status newsletter
**tidak tercatat** — tidak ada nomor field, nama atribut, atau tata
letak node yang terverifikasi untuk keduanya di pohon ini.

Karena itu seluruh bentuk di fragmen ini adalah **bentuk lokal v3**
yang didefinisikan modulnya sendiri (`src/services/scheduled.ts` dan
`src/services/newsletter-status.ts`), BUKAN klaim bentuk wire server:

- D-1481-B: envelope lokal adalah protobuf lokal modul (field lokal
  1–4, lihat entri) yang membawa byte proto konten hasil encoder pohon
  yang sudah terverifikasi, terenkripsi dengan kunci pengungkap.
  Pengiriman stanza terjadwal sungguhan ke server = **PARTIAL /
  DEFERRED** sampai bentuk wire-nya tercatat.
- D-1481-C: node status adalah node lokal modul; SATU-SATUNYA bagian
  yang mengikuti bentuk tercatat pohon adalah node reaksi, yang
  memakai persis pola reaksi newsletter yang sudah ada di
  `src/services/newsletter.ts` (stanza `<message type="reaction">`
  dengan anak `<reaction code="…">`, dan `edit="7"` untuk melepas).
  Bentuk stanza status/revoke server = **PARTIAL / DEFERRED**.

Vektor emas di fragmen ini adalah hex nyata dari encoder pohon sendiri
atas masukan uji tetap, dan lulus uji round-trip di
`test/phase2-scheduled.test.mjs`.

---

## D-1481-B — Pesan terjadwal protokol (permukaan lokal)

### Envelope pesan terjadwal terenkripsi

| Kolom | Isi |
|---|---|
| Nama bentuk | scheduled message envelope (local) |
| Kunci konten publik | (bukan kunci konten) — fungsi `encodeScheduledMessage` / `decodeScheduledMessage` di `src/services/scheduled.ts` |
| Bentuk proto | Protobuf LOKAL modul: field 1 = chatId (string), field 2 = sendAtSeconds (varint, detik unix absolut), field 3 = payload terenkripsi kunci pengungkap (bytes; tata letak iv 12 byte ‖ ciphertext ‖ tag GCM 16 byte), field 4 = id terjadwal (string, hanya bila pemanggil memasoknya). Plaintext payload adalah byte proto konten dari `buildMessageProto` pohon |
| Aturan generate | chatId wajib string tidak kosong dan terklasifikasi chat (user/group) atau newsletter; sendAtSeconds wajib integer aman; jendela divalidasi terhadap nowSeconds pemanggil: selisih 600..1.209.600 detik (14 hari) untuk chat, 600..2.592.000 detik (30 hari) untuk newsletter — di luar itu ditolak `scheduled/invalid-window`; konten wajib lolos `buildMessageProto`; lampiran media maks 1 (lihat aturan hitung pada entri batas di bawah) — lebih dari itu ditolak `scheduled/too-many-media`; reveal key wajib tepat 32 byte |
| Syarat relay | Node `<biz>`: tidak berlaku (tidak ada stanza yang dibangun). Stempel `messageSecret`: tidak. Pengiriman wire = DEFERRED (bentuk tak tercatat) |
| Syarat kutipan dan sebutan | Mengikuti konten di dalam payload (contextInfo konten dipertahankan apa adanya oleh encoder pohon) |
| Peringatan render | Envelope ini tidak pernah dikirim apa adanya ke server pada versi ini; ia adalah permukaan lokal tervalidasi + bukti enkripsi round-trip |
| Aturan pengalamatan | chatId mengikuti mode chat; newsletter wajib alamat `@newsletter` |
| Status vektor | Terverifikasi (lokal) — vektor `scheduled-envelope-basic` |

Vektor (diisi dari encoder v3 sendiri; kunci pengungkap uji =
0x00..0x1f berurutan, IV uji = 0x00..0x0b berurutan, nowSeconds tetap
1.700.000.000, sendAtSeconds = now + 3600, konten teks tetap):

```json
{
  "name": "scheduled-envelope-basic",
  "shape": "scheduled message envelope (local)",
  "bytes": "0a1536323831313140732e77686174736170702e6e65741090fecfaa061a27000102030405060708090a0b4d0b827eb78fa37ffa20fb1becfff0a81c091eb12ae0b65b3b9564",
  "notes": "Envelope lokal atas konten teks 'Terjadwal' untuk chat uji 628111@s.whatsapp.net; decode dengan kunci yang sama mengembalikan chatId, sendAtSeconds, dan konten yang identik; decode dengan kunci lain gagal terstruktur."
}
```

### Enkripsi kunci pengungkap (reveal key)

| Kolom | Isi |
|---|---|
| Nama bentuk | reveal-key encryption (AES-256-GCM) |
| Kunci konten publik | (bukan kunci konten) — fungsi `encryptWithRevealKey` / `decryptWithRevealKey`, `generateRevealKey` |
| Bentuk proto | Bukan proto: byte mentah iv (12) ‖ ciphertext ‖ tag (16). Kunci tepat 32 byte; IV acak 12 byte per enkripsi kecuali pemanggil memasok IV tetap (untuk vektor/uji) |
| Aturan generate | Plaintext wajib Uint8Array tidak kosong; kunci bukan 32 byte ditolak `scheduled/reveal-key-invalid`; IV yang dipasok bukan 12 byte ditolak `scheduled/reveal-iv-invalid` |
| Syarat relay | Tidak berlaku |
| Syarat kutipan dan sebutan | Tidak berlaku |
| Peringatan render | Kegagalan autentikasi GCM (kunci salah / byte diubah) selalu `scheduled/reveal-decrypt-failed`, tidak pernah plaintext parsial |
| Aturan pengalamatan | Tidak berlaku |
| Status vektor | Terverifikasi — vektor `reveal-key-basic` |

Vektor (kunci uji 0x00..0x1f, IV uji 0x00..0x0b, plaintext tetap
'jadwal-terbuka' sebagai byte UTF-8):

```json
{
  "name": "reveal-key-basic",
  "shape": "reveal-key encryption (AES-256-GCM)",
  "bytes": "000102030405060708090a0b2d63b26ca489ef6fe833f5feda882122a4621e86b89d2bd25c3ca84aaf27",
  "notes": "Membuktikan tata letak iv‖ciphertext‖tag dan round-trip AES-256-GCM dengan kunci pengungkap 32 byte."
}
```

### Batas penjadwalan (aturan, bukan bentuk)

| Kolom | Isi |
|---|---|
| Nama bentuk | scheduled limits |
| Kunci konten publik | (bukan kunci konten) — konstanta `SCHEDULED_PER_CHAT_CAP`, `SCHEDULED_MAX_MEDIA_ATTACHMENTS`, `SCHEDULED_MIN_DELAY_SECONDS`, `SCHEDULED_CHAT_MAX_DELAY_SECONDS`, `SCHEDULED_NEWSLETTER_MAX_DELAY_SECONDS`, dan kelas `ScheduledMessageRegistry` |
| Bentuk proto | Tidak ada |
| Aturan generate | Cap 30 entri terjadwal per chat ditegakkan registry lokal per instance: entri ke-31 untuk chat yang sama ditolak `scheduled/chat-cap-exceeded` (konteks membawa chatId, cap, count). Hitung media: bentuk media tunggal (image/video/audio/document/sticker/stickerAudio) = 1; album = jumlah itemnya (atau jumlah expected counts bila item tak ada); gambar produk = 1; bentuk lain = 0. Lebih dari 1 ditolak `scheduled/too-many-media` SEBELUM enkripsi/encode |
| Syarat relay | Tidak berlaku |
| Syarat kutipan dan sebutan | Tidak berlaku |
| Peringatan render | Cap dan jendela adalah fakta tercatat recon; penegakannya di sini lokal (per instance registry), bukan klaim penegakan server |
| Aturan pengalamatan | Per chat sesuai chatId tervalidasi |
| Status vektor | Terverifikasi oleh uji batas di `test/phase2-scheduled.test.mjs` (tanpa vektor byte) |

### Pengungkapan bersyarat (conditional reveal)

| Kolom | Isi |
|---|---|
| Nama bentuk | conditional reveal message (local) |
| Kunci konten publik | (bukan kunci konten) — fungsi `buildConditionalRevealMessage` |
| Bentuk proto | Pasangan lokal { envelope, revealKey }: envelope sama dengan entri envelope di atas; revealKey adalah kunci 32 byte yang menahan plaintext — tanpa kunci itu `decodeScheduledMessage` gagal terstruktur, dengan kunci itu konten terbuka utuh |
| Aturan generate | Sama dengan envelope; kunci dibuat acak bila pemanggil tidak memasoknya, dan kunci yang dipasok divalidasi 32 byte. Kunci TIDAK pernah tertanam di dalam envelope |
| Syarat relay | Tidak berlaku; distribusi kunci ke penerima adalah urusan pemanggil di luar modul ini |
| Syarat kutipan dan sebutan | Mengikuti konten |
| Peringatan render | Semantik lokal ini berdiri di samping bentuk terjadwal-server tercatat (HB-795 addendum 97, entri berikut); slot dispatch stanza-nya tetap DEFERRED |
| Aturan pengalamatan | Sama dengan envelope |
| Status vektor | Terverifikasi oleh uji round-trip conditional-reveal di `test/phase2-scheduled.test.mjs` (memakai vektor envelope yang sama) |

### Conditional reveal terjadwal-server (HB-795 addendum 97)

| Kolom | Isi |
|---|---|
| Nama bentuk | server-scheduled conditional reveal |
| Kunci konten publik | (bukan kunci konten) — fungsi `sealScheduledMessage`, `openScheduledMessage`, `buildServerScheduledMessage`, `parseServerScheduledMessage`, konstanta `SCHEDULED_SECRET_ENC_TYPE` = 3 di `src/services/scheduled.ts` |
| Bentuk proto | Bentuk tercatat donor: proto pesan di-seal AES-256-GCM di bawah kunci reveal sekali-pakai yang dipegang server; hasil seal dibawa sebagai `secretEncryptedMessage` tipe SCHEDULED_MESSAGE (`secretEncType` 3, tata letak D-1475-A: targetMessageKey 1, encPayload 2, encIv 3, secretEncType 4, remoteKeyId 5) dengan encIv + encPayload terpisah dan revealKeyId sebagai remoteKeyId; opsi dispatch tercatat `scheduleAt` / `revealKeyId` |
| Aturan generate | Hanya konten conversation/extendedText/image/video; target hosted/newsletter/broadcast/bot, konten edit, dan konten view-once ditolak terstruktur sebelum seal; jendela chat tercatat (600 dtk .. 14 hari) berlaku; kunci reveal tidak pernah tertanam di pesan |
| Syarat relay | Slot stanza yang membawa `scheduleAt` ke server TIDAK tercatat — konstruksi sisi kirim + parse dialokasikan sesuai bukti tercatat, dispatch tetap urusan pemanggil; permukaan receive terjadwal tetap terparkir sejak 3.0.28 |
| Peringatan render | `parseServerScheduledMessage` hanya membuka tipe 3; add-on edit tipe 2 tidak terbuka lewat permukaan ini |
| Status vektor | Terverifikasi oleh `fix330-fix1462-scheduled-message-conditional-reveal` |

### Pembatalan jadwal (unschedule) + node meta + NACK 419

| Kolom | Isi |
|---|---|
| Nama bentuk | unschedule descriptor / scheduled meta node / scheduled NACK (local) |
| Kunci konten publik | (bukan kunci konten) — fungsi `buildUnscheduleProtocolMessage`, `buildScheduledMsgMetaNode`, `scheduledErrorFromNack`, `isScheduledNack419`, konstanta `SCHEDULED_NACK_CODE` = 419 |
| Bentuk proto | Deskriptor lokal tervalidasi { kind: 'unschedule', chatId, scheduledId } dan node meta lokal `<scheduled id to send_at>` — keduanya bentuk modul, BUKAN stanza wire. Tidak ada nomor type protokol yang dikarang untuk pembatalan: type protokol pohon yang tercatat (0/3/11/14/27) tidak memuat pembatalan jadwal |
| Aturan generate | chatId + scheduledId wajib string tidak kosong. NACK: node/stanza error dibaca lewat penjaga pohon (`stanzaErrorOf`); kode stanza '419' menjadi KernelError `scheduled/nack-419`, kode lain menjadi `scheduled/nack`, tanpa error menjadi `scheduled/invalid-nack` |
| Syarat relay | Tidak berlaku — pengiriman pembatalan ke server = DEFERRED |
| Syarat kutipan dan sebutan | Tidak berlaku |
| Peringatan render | 419 adalah fakta tercatat recon sebagai kode NACK permukaan terjadwal; pemetaan ini hanya menerjemahkan kode itu ke error terstruktur lokal |
| Aturan pengalamatan | Mengikuti chatId |
| Status vektor | Terverifikasi oleh uji NACK/meta di `test/phase2-scheduled.test.mjs` (tanpa vektor byte) |

---

## D-1481-C — Pengirim status newsletter (permukaan lokal)

### Node status newsletter

| Kolom | Isi |
|---|---|
| Nama bentuk | newsletter status node (local) |
| Kunci konten publik | (bukan kunci konten) — fungsi `buildNewsletterStatusNode`, `makeNewsletterStatusSender` di `src/services/newsletter-status.ts` |
| Bentuk proto | Node LOKAL modul: `<message to="<jid newsletter>">` dengan satu anak `<status>` yang isinya byte proto konten dari `buildMessageProto` (konten apa pun yang encoder pohon dukung, termasuk teks). Atribut stanza selain `to` TIDAK dikarang |
| Aturan generate | jid wajib terklasifikasi newsletter (`@newsletter`); konten wajib ada dan lolos encoder pohon; kegagalan bentuk = error terstruktur `newsletter-status/*` |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak. Pengiriman memakai `SessionPort.sendNode` pohon |
| Syarat kutipan dan sebutan | Mengikuti konten (contextInfo konten) |
| Peringatan render | Bentuk stanza status server tidak tercatat — node ini adalah permukaan lokal; kesesuaian wire = DEFERRED |
| Aturan pengalamatan | Wajib alamat newsletter |
| Status vektor | Terverifikasi (lokal) — vektor `newsletter-status-basic` (hex = enkode codec biner pohon atas node lokal) |

Vektor (jid uji tetap 120363000@newsletter, konten teks tetap
'Status kanal'):

```json
{
  "name": "newsletter-status-basic",
  "shape": "newsletter status node (local)",
  "bytes": "00f8041311faff85120363000ffc0a6e6577736c6574746572f801f8020bfc0e0a0c537461747573206b616e616c",
  "notes": "Hex adalah encodeNode (codec biner pohon) atas node status lokal; membuktikan bentuk node lokal + byte proto konten teks di dalam anak <status>."
}
```

### Node reaksi status newsletter

| Kolom | Isi |
|---|---|
| Nama bentuk | newsletter status reaction node |
| Kunci konten publik | (bukan kunci konten) — fungsi `buildNewsletterStatusReactionNode` |
| Bentuk proto | Persis pola reaksi newsletter tercatat pohon (`NewsletterService.reactToMessage`): `<message to type="reaction" server_id="…">` dengan anak `<reaction code="…">`; tanpa code (melepas reaksi) atribut `edit="7"` dan anak `<reaction>` kosong |
| Aturan generate | jid wajib newsletter; serverId wajib string tidak kosong; reaction (bila ada) wajib string tidak kosong |
| Syarat relay | Pengiriman lewat `SessionPort.query` seperti pola tercatat, jawaban divalidasi `assertIqOk` pohon |
| Syarat kutipan dan sebutan | Tidak berlaku |
| Peringatan render | Satu-satunya entri fragmen ini yang bentuk stanzanya tercatat di pohon |
| Aturan pengalamatan | Wajib alamat newsletter |
| Status vektor | Terverifikasi oleh uji bentuk node di `test/phase2-scheduled.test.mjs` (kesetaraan pola dengan reactToMessage) |

### Node cabut status newsletter (revoke)

| Kolom | Isi |
|---|---|
| Nama bentuk | newsletter status revoke node (local) |
| Kunci konten publik | (bukan kunci konten) — fungsi `buildNewsletterStatusRevokeNode` |
| Bentuk proto | Node LOKAL modul: `<message to="<jid newsletter>" server_id="…">` dengan satu anak `<revoke>` kosong. Bentuk stanza cabut server TIDAK tercatat = PARTIAL |
| Aturan generate | jid wajib newsletter; serverId wajib string tidak kosong |
| Syarat relay | Pengiriman lewat `SessionPort.sendNode` |
| Syarat kutipan dan sebutan | Tidak berlaku |
| Peringatan render | Permukaan lokal tervalidasi saja; wire = DEFERRED |
| Aturan pengalamatan | Wajib alamat newsletter |
| Status vektor | Terverifikasi (lokal) oleh uji bentuk node di `test/phase2-scheduled.test.mjs` |

### Ack status newsletter

| Kolom | Isi |
|---|---|
| Nama bentuk | newsletter status ack parse |
| Kunci konten publik | (bukan kunci konten) — fungsi `parseNewsletterStatusAck` |
| Bentuk proto | Bukan bentuk keluar: parser atas node jawaban — membaca atribut `id` dan `server_id`, dan anak `<error>` lewat penjaga pohon (`stanzaErrorOf`): ada error → KernelError `newsletter-status/ack-error` membawa kode/teks stanza; node bukan objek/node tanpa identitas apa pun → `newsletter-status/invalid-ack` |
| Aturan generate | Tidak berlaku (parser) |
| Syarat relay | Dipakai pengirim (`makeNewsletterStatusSender`) pada jawaban `query` untuk reaksi, dan tersedia untuk jawaban status/revoke bila jalur wire-nya kelak tercatat |
| Syarat kutipan dan sebutan | Tidak berlaku |
| Peringatan render | Bentuk ack server tidak tercatat; parser ini defensif terhadap bentuk umum node pohon (atribut + anak error), bukan klaim tata letak ack |
| Aturan pengalamatan | Tidak berlaku |
| Status vektor | Terverifikasi oleh uji ack ok/error/rusak di `test/phase2-scheduled.test.mjs` |

<!-- end fragment p2-scheduled -->

<!-- begin fragment p2-constructors -->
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
| Kunci konten publik | Bentuk wire-nya kini TERCATAT dari skema (lihat dua entri sesudah ini): kunci konten `scheduledCallCreation` / `scheduledCallEdit` di `src/services/message-proto.ts`. Konstruktor deskriptif `buildScheduledCallMessage` di `src/services/modern-constructors.ts` tetap DEFERRED (lihat catatan) |
| Bentuk proto | TERCATAT dari skema referensi (Batch C 3.0.6): Message field 61 = ScheduledCallCreationMessage, field 65 = ScheduledCallEditMessage — tata letak sub-pesan persis pada dua entri berikutnya |
| Aturan generate | Masukan deskriptif tervalidasi: `startTime` angka wajib, disanitasi finite dan positif; `mode` opsional `create`/`edit` (bawaan `create`); mode `edit` wajib `callId` string tidak kosong. Sesudah validasi: ditolak DEFERRED |
| Syarat relay | Untuk kunci konten message-proto: pipa generate↔relay bersama seperti kunci konten lain. Untuk konstruktor deskriptif: tidak dapat ditetapkan |
| Peringatan render | Konstruktor deskriptif TETAP deferred walau bentuk wire-nya kini tercatat: kontrak masukannya yang tercatat (mode `edit` hanya membawa `callId` string) tidak dapat membentuk MessageKey tercatat (chat + id + participant) yang dituntut bentuk edit, dan unit `startTime`-nya tidak dinyatakan skema — memetakannya berarti mengarang. Pemanggil memakai kunci konten `scheduledCallCreation`/`scheduledCallEdit` langsung lewat pipa pesan |
| Status vektor | Bentuk wire: Terverifikasi — vektor `scheduled-call-creation-basic` + `scheduled-call-edit-cancel`. Konstruktor deskriptif: DEFERRED (alasan di atas) |

#### Pesan pembuatan panggilan terjadwal (scheduledCallCreation)

| Kolom | Isi |
|---|---|
| Nama bentuk | scheduled call creation message |
| Kunci konten publik | `scheduledCallCreation` — `buildMessageProto` / `parseMessageProto` di `src/services/message-proto.ts`, tipe `ScheduledCallCreationInput` |
| Bentuk proto | Message field 61 (bytes). Sub-pesan: field 1 `scheduledTimestampMs` int64 (varint, ms); field 2 enum callType (UNKNOWN 0, VOICE 1, VIDEO 2); field 3 `title` string. Skema tidak menamai field contextInfo untuk bentuk ini |
| Aturan generate | `scheduledTimestampMs` wajib angka finite non-negatif (di-trunc; dienkode varint 64-bit); `callType` opsional `voice`/`video` (selain itu ditolak `invalid-scheduled-call`); `title` opsional string. Parse: nilai enum selain 1/2 tidak memunculkan `callType` (tidak dikarang) |
| Status vektor | Terverifikasi — vektor `scheduled-call-creation-basic` (decoder independen memverifikasi field 61 + sub-field 1/2/3 dari byte yang sama) |

Vektor (masukan tetap `{ scheduledTimestampMs: 1893456000000, callType: 'video', title: 'Team call' }`; hex = buildMessageProto):

```json
{
  "name": "scheduled-call-creation-basic",
  "shape": "scheduled call creation message",
  "bytes": "ea03140880e896d68d3710021a095465616d2063616c6c",
  "notes": "Field 61 membungkus sub-pesan: field 1 varint 1893456000000, field 2 varint 2 (VIDEO), field 3 'Team call'. Round-trip parseMessageProto mengembalikan masukan yang sama."
}
```

#### Pesan edit panggilan terjadwal (scheduledCallEdit)

| Kolom | Isi |
|---|---|
| Nama bentuk | scheduled call edit message |
| Kunci konten publik | `scheduledCallEdit` — `buildMessageProto` / `parseMessageProto` di `src/services/message-proto.ts`, tipe `ScheduledCallEditInput` |
| Bentuk proto | Message field 65 (bytes). Sub-pesan: field 1 MessageKey (remoteJid 1 string, fromMe 2 bool, id 3 string, participant 4 string — skema MessageKey tercatat); field 2 enum editType (UNKNOWN 0, CANCEL 1 — satu-satunya edit yang dinamai skema) |
| Aturan generate | `key` wajib kunci lengkap (chat + id tidak kosong, penjaga `buildMessageKey` bersama); `editType` opsional, hanya `cancel` diterima (selain itu ditolak `invalid-scheduled-call`). Parse: editType selain 1 tidak memunculkan `editType` |
| Status vektor | Terverifikasi — vektor `scheduled-call-edit-cancel` (decoder independen memverifikasi field 65 + MessageKey 1/2/3/4 + editType 1) |

Vektor (masukan tetap key `{ chat: '628111@s.whatsapp.net', fromMe: true, id: 'CALLMSG1', participant: '628222@s.whatsapp.net' }`, `editType: 'cancel'`; hex = buildMessageProto):

```json
{
  "name": "scheduled-call-edit-cancel",
  "shape": "scheduled call edit message",
  "bytes": "8a043e0a3a0a1536323831313140732e77686174736170702e6e657410011a0843414c4c4d534731221536323832323240732e77686174736170702e6e65741001",
  "notes": "Field 65 membungkus sub-pesan: field 1 MessageKey (remoteJid, fromMe=true, id, participant), field 2 varint 1 (CANCEL). Round-trip parseMessageProto mengembalikan masukan yang sama."
}
```

#### Konstruktor sebutan status (status-mention)

| Kolom | Isi |
|---|---|
| Nama bentuk | status mention message |
| Kunci konten publik | `statusMention` (`{ key, group? }`) + `buildStatusMentionMessage` (`src/services/modern-constructors.ts`) + meta stanza `buildStatusMentionMetaNode` / `buildStatusMentionedUsersNode` (`src/services/content.ts`). Sebutan pada contextInfo pesan biasa adalah mekanisme lain yang sudah tercatat |
| Bentuk proto | Pesan protokol (field 12): key pesan status (field 1, tata letak key baku), type 25 (STATUS_MENTION_MESSAGE, tercatat dari bukti donor run-2935). Pemberitahuan selalu membawa stempel messageSecret (MessageContextInfo field 35 field 3). Nama amplop donor `statusMentionMessage`/`groupStatusMentionMessage` (bentuk future-proof `{message}`) tercatat, tetapi nomor field Message-nya TIDAK tercatat di sumber pohon ini — pemberitahuan terenkode sebagai pesan protokol telanjang, bentuk tercatat yang sama dengan lengan protokol lain di lapisan ini; penerimaan server live belum terverifikasi |
| Aturan generate | `key` wajib kunci lengkap (penjaga `buildMessageKey` bersama); `group` boolean bila dinyatakan (memilih meta stanza, bukan byte proto). Konstruktor: `statusKey` lengkap + `mentions` 1..64 alamat pengguna/grup (didedupe urutan pemanggil) |
| Syarat relay | Parse type 25 tanpa kunci status lengkap = `content/unknown-shape`. Relay membangun ulang pemberitahuan + stempel rahasia; penanda grup tidak terbawa byte proto (amplop tak tercatat nomornya) sehingga relay pemberitahuan grup memakai meta pengguna — batas tercatat |
| Syarat kutipan dan sebutan | Pemberitahuan bukan pratinjau kutipan (kind terbuang dari stub). Relay statusnya sendiri membawa meta `<mentioned_users><to jid/></mentioned_users>` dan daftar penerima status hasil ekspansi peserta grup; pemberitahuan per target membawa meta `is_status_mention="true"` (grup: `is_group_status_mention="true"`) |
| Peringatan render | Tanpa meta stanza pemberitahuan tidak dirender sebagai sebutan; jalur kirim wajib memasang `metaNode` hasil build |
| Aturan pengalamatan | Status ter-relay ke `status@broadcast`; pemberitahuan ter-relay per target sebutan (pengguna atau grup) |
| Status vektor | Terverifikasi — vektor `status-mention-notice` di bawah |

Vektor:

```json
{
  "name": "status-mention-notice",
  "shape": "status mention message",
  "bytes": "62260a220a1536323832323240732e77686174736170702e6e657410011a07535441545553311019",
  "notes": "Pesan protokol (field 12): key STATUS1 dari 628222@s.whatsapp.net (fromMe), type 25. Build lewat buildOutgoing menambahkan stempel messageSecret dan metaNode is_status_mention. Round-trip parseMessageProto mengembalikan kunci yang sama."
}
```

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

<!-- end fragment p2-constructors -->

<!-- begin fragment p2-pairing -->
# Fragmen Katalog Fase 2 — Pairing Code (D-1483-A + D-1484-A)

Status: entri katalog untuk bentuk pairing-code. Ditulis HANYA dari fakta
protokol tercatat pada recon internal run-1483/run-1484. Bentuk wire di
luar daftar fakta di bawah ditandai **PARTIAL** — tidak dikarang.

## Fakta tercatat (kontrak)

1. Normalisasi nomor pairing: hasil 6–15 digit, digit pertama bukan `0`.
2. Permintaan kode berjalan lewat IQ berisi node `link_code_companion_reg`
   stage `companion_hello`; nonce pairing = tepat SATU byte NUL
   (bukan karakter ASCII `'0'`).
3. Referensi pairing (ref): TTL 180.000 ms + grace 30.000 ms; validasi
   ketat — perbandingan byte-eksak (Buffer.equals) terhadap ref yang
   disimpan, dan umur ref di dalam TTL+grace.
4. State pairing pending: kredensial provisional
   (`me`/`pairingCode`/`pairingEphemeralKeyPair`/`pairingCodeRef`/
   `pairingCodeGeneratedAt`) di-rollback dari snapshot saat
   kedaluwarsa/batal/selesai (end).
5. Konflik terstruktur 409 bila akun sudah terdaftar atau ada request
   pending.
6. Kode kustom: tepat 8 karakter alfanumerik.
7. `cancelPairingCode` membatalkan pending + rollback.
8. Timeout pairing dapat dikonfigurasi, min 30.000 ms, maks 180.000 ms.
9. Handler `link_code_companion_reg`: hanya stage `primary_hello` yang
   memicu `companion_finish`; cap 3 percobaan; dedup saat finish sedang
   in-flight; finish berjalan di latar (ACK notifikasi tidak tertahan);
   `registered=true` TIDAK diset di handler (menunggu pair-success);
   ref yang dikirim adalah ref dari jawaban `companion_hello`, bukan
   gema notifikasi.
10. Kode hanya diekspos sesudah server mengembalikan ref — permintaan
    berjalan lewat jalur query (menunggu jawaban), bukan kirim-but.
11. Klasifikasi error node (D-1484-A): kode `429` atau teks
    `rate-overlimit` → error terstruktur 429 dengan `isRateLimited`,
    `retryable: false`, dan `retryAfterMs` (dari `retry_after_ms`, atau
    `retry_after` detik → ms). `requestPairingCode` yang kena rate-limit
    → rollback kredensial provisional + error 429 berisi petunjuk retry,
    TANPA auto-retry. Error node umum juga lewat classifier yang sama.

## PARTIAL (di luar fakta tercatat — jangan dianggap terverifikasi)

- Tata letak child di bawah node stage (`link_code_pairing_nonce`,
  `phone`, `pairing_code`, `ephemeral` pada hello; node `ref` pada
  finish; bungkus `notification` pada finish; atribut `to`/`xmlns` pada
  IQ hello): record hanya menetapkan nama node stage, stage-nya, dan
  byte nonce. Layout v3 di `src/kernel/session/pairing-code.ts` adalah
  pilihan minimal v3 sampai sub-bentuk ini terverifikasi.
- Cara ref diekstrak dari jawaban hello: v3 menerima child `ref` di
  bawah node `link_code_companion_reg`, atau konten byte/string node
  itu sendiri. Bentuk lain → ref dianggap tidak ada → request gagal
  terstruktur + rollback.
- Nilai bawaan timeout 120.000 ms adalah pilihan v3 di dalam rentang
  tercatat 30–180 dtk.
- Alfabet kode yang di-generate v3 (A–Z0–9) memenuhi aturan tercatat
  "8 alfanumerik"; record tidak menetapkan alfabet generate.

## Entri katalog

| Kolom | Isi |
|---|---|
| Nama bentuk | pairing code request (companion registration) |
| Kunci konten publik | `client.requestPairingCode(phone, customCode?) -> Promise<string>`; `client.cancelPairingCode() -> Promise<boolean>` |
| Bentuk proto | IQ `type=set` berisi node `link_code_companion_reg` stage `companion_hello` dengan nonce 1 byte NUL (lihat PARTIAL untuk layout child); jawaban IQ membawa ref pairing |
| Aturan generate | Nomor dinormalisasi dulu (6–15 digit, tanpa 0 di depan); kode kustom divalidasi tepat 8 alfanumerik atau di-generate memenuhi bentuk yang sama; kredensial provisional diambil dari snapshot; kode hanya dikembalikan sesudah ref diterima |
| Syarat relay | Tidak berlaku (bukan bentuk pesan relay) |
| Syarat kutipan dan sebutan | Tidak ada |
| Peringatan render | Nonce ASCII `'0'` adalah fakta wire yang SALAH — wajib byte NUL tunggal. Ref gema notifikasi tidak boleh dipakai; ref tersimpan dari hello yang dipakai |
| Aturan pengalamatan | Nomor bentuk internasional digit-saja hasil normalisasi |
| Status vektor | Terverifikasi oleh tes v3 sendiri — vektor `pairing-companion-hello-nonce`, `pairing-phone-normalization`, `pairing-ref-validity`, `pairing-rate-limit-classifier` di `test/phase2-pairing-code.test.mjs` |

## Vektor emas

```json
{
  "name": "pairing-companion-hello-nonce",
  "shape": "pairing code request (companion registration)",
  "bytes": "00",
  "notes": "Konten node link_code_pairing_nonce pada stanza companion_hello yang ditangkap port palsu: tepat satu byte NUL (hex 00), membuktikan nonce bukan ASCII '0' (hex 30) dan bukan string kosong."
}
```

```json
{
  "name": "pairing-phone-normalization",
  "shape": "pairing code request (companion registration)",
  "bytes": "363238313233343536373839",
  "notes": "Hex UTF-8 dari hasil normalisasi masukan '+62 812-3456-789' -> '628123456789' (diterima); '08123456789' (0 di depan), '12345' (5 digit), dan 16 digit ditolak terstruktur."
}
```

```json
{
  "name": "pairing-ref-validity",
  "shape": "pairing code request (companion registration)",
  "bytes": "7265662d746573742d3031",
  "notes": "Hex UTF-8 ref uji 'ref-test-01': valid pada umur 180000 ms dan 210000 ms (TTL+grace), tidak valid pada 210001 ms, dan tidak valid untuk kandidat byte berbeda pada umur berapa pun."
}
```

```json
{
  "name": "pairing-rate-limit-classifier",
  "shape": "pairing code request (companion registration)",
  "bytes": "343239",
  "notes": "Hex UTF-8 kode '429': attrs {code:'429', retry_after:'2'} terklasifikasi 429 dengan retryAfterMs 2000, isRateLimited true, retryable false; teks 'rate-overlimit' juga terklasifikasi 429; retry_after_ms menang atas retry_after."
}
```

<!-- end fragment p2-pairing -->

<!-- begin fragment p2-builder -->
# Fragmen Katalog Fase 2 — Builder Set (D-1487-A/B/C)

Status: fragmen untuk digabung koordinator ke `spec/content-catalog.md`.
Sumber deskripsi tercatat: laporan farm MEGA-1486 (irisan npm ekor) —
tiga nama permukaan dengan deskripsi perilaku, TANPA bentuk wire baru:
(1) builder pesan terpadu versi 4.7 dengan namespace berisi pembangun
respons kaya AI, tombol alir asli, tombol klasik, carousel, dan toolkit;
(2) pemeriksa status ban nomor lewat API eksternal (`checkBan`);
(3) menu kaya (`sendRich`) dengan gambar header opsional, tombol aksi,
kartu carousel, dan footer tautan.

ATURAN fragmen ini (invarian D): TIDAK ADA bentuk wire baru. Setiap
pembangun mengkompilasi ke bentuk yang SUDAH terverifikasi di katalog
utama (respons kaya AI field 97, kartu interaktif field 45, tombol
warisan field 42) lewat encoder bersama `message-proto.ts`. Faset yang
deskripsinya tercatat tetapi bentuk wire-nya TIDAK tercatat di katalog
utama divalidasi penuh lalu dilaporkan per-faset pada daftar `deferred`
hasil — pola yang sama dengan pembangun primitif kaya yang sudah ada —
tidak di-encode dengan field karangan dan tidak dibuang senyap.

## Entri A — Pembangun pesan terpadu (MessageBuilder, D-1487-A)

| Kolom | Isi |
|---|---|
| Nama bentuk | Pembangun pesan terpadu (bukan kunci konten baru) |
| Kunci konten publik | (bukan kunci konten baru) — kelas `AIRichBuilder`, `ButtonBuilder`, `ButtonV2Builder`, `CarouselBuilder`, dikelompokkan pada konstanta `MB`; konstanta versi `MESSAGE_BUILDER_VERSION = '4.7'` |
| Bentuk proto | Sama persis dengan bentuk sasaran kompilasi: AIRich → respons kaya AI (field 97); Button → kartu interaktif native flow (field 45); ButtonV2 → tombol warisan (field 42); Carousel → kartu interaktif dengan field carousel 7 |
| Aturan generate | Metode tercatat saja: AIRich `setTitle/setFooter/addText/addCode/addTable/addSuggest`; Button `setTitle/setBody/setFooter/setImage/addReply/addUrl/addCopy/toCard`; ButtonV2 `setTitle/setSubtitle/setBody/setFooter/setThumbnail/addButton`; Carousel `setBody/setFooter/addCard`. Semua masukan divalidasi di batas (string tidak kosong, URL http(s) untuk faset URL, koleksi terbatas: tombol ≤32, kartu ≤32, primitif mengikuti batas pembangun kaya). Tombol balas Button dikompilasi persis pola vektor katalog `interactive-card-biz-basic` (nama `cta`, paramsJson `{"id":...}`) |
| Faset deferred (tercatat, tanpa bentuk wire tercatat) | Button `setImage` dan header media kartu carousel (bentuk interaktif v3 tidak membawa field header media); ButtonV2 `setTitle/setSubtitle/setThumbnail` (bentuk tombol warisan hanya membawa contentText/footerText/tombol); AIRich `setTitle/setFooter` serta primitif code/table/suggestions (mengikuti daftar deferred pembangun primitif kaya); Toolkit `getMp4Preview` (bergantung perkakas eksternal di luar pohon, tanpa bentuk tercatat) dan ekspor `bind` (disebut tanpa deskripsi perilaku apa pun) |
| Syarat relay | Mengikuti bentuk sasaran; keluarga interaktif (Button/Carousel) mewarisi syarat `<biz>` + stempel `messageSecret` dan aturan PN dari entri 4.3 katalog utama |
| Syarat kutipan dan sebutan | contextInfo baku lewat bentuk sasaran |
| Peringatan render | Kartu carousel menurut deskripsi tercatat WAJIB ber-header gambar/video; pembangun menegakkan kehadiran URL media di tingkat builder, tetapi faset medianya sendiri deferred (lihat atas) — kartu terkirim tanpa media header pada versi ini |
| Aturan pengalamatan | Mengikuti bentuk sasaran; interaktif wajib PN |
| Status vektor | Terverifikasi pada perubahan yang sama — vektor `builder-button-basic`, `builder-button-url-copy`, `builder-buttonv2-basic`, `builder-carousel-basic`, `builder-airich-basic` (hex nyata dari encoder v3 sendiri, diisi pada perubahan yang sama) |

Vektor:

```json
{
  "name": "builder-button-basic",
  "shape": "Pembangun pesan terpadu",
  "bytes": "ea02590a0d0a0b53656c656374204d656e7512220a2043686f6f7365206f6e65206f6620746865206f7074696f6e732062656c6f772e1a0a0a085069636b206f6e6532180a140a03637461120d7b226964223a2270696e67227d1801",
  "notes": "Button: title 'Select Menu', body 'Choose one of the options below.', footer 'Pick one', satu tombol balas ('Ping','ping'). Membuktikan kompilasi fluent → bentuk interaktif katalog tanpa pembungkus tambahan."
}
```

```json
{
  "name": "builder-button-url-copy",
  "shape": "Pembangun pesan terpadu",
  "bytes": "ea02d20112110a0f5069636b20616e20616374696f6e2e32bc010a6b0a076374615f75726c12607b22646973706c61795f74657874223a224f70656e2057656273697465222c2275726c223a2268747470733a2f2f6578616d706c652e636f6d222c226d65726368616e745f75726c223a2268747470733a2f2f6578616d706c652e636f6d227d0a4b0a086374615f636f7079123f7b22646973706c61795f74657874223a22436f707920436f6465222c226964223a224b4f44452d31222c22636f70795f636f6465223a224b4f44452d31227d1801",
  "notes": "Button: body 'Pick an action.', satu tombol URL ('Open Website','https://example.com') dan satu tombol salin ('Copy Code','KODE-1'). Membuktikan kompilasi fluent ke bentuk interaktif katalog dengan paramsJson tercatat D-1697-A: cta_url {display_text,url,merchant_url=url} dan cta_copy {display_text,id=copy_code,copy_code}."
}
```

```json
{
  "name": "builder-buttonv2-basic",
  "shape": "Pembangun pesan terpadu",
  "bytes": "d20244321143686f6f736520616e20616374696f6e2e3a09466f6f7465722056324a100a046d656e7512060a044d656e7518014a100a0470696e6712060a0450696e6718015002",
  "notes": "ButtonV2: body 'Choose an action.', footer 'Footer V2', dua tombol ('Menu','menu') dan ('Ping','ping'). Membuktikan kompilasi fluent → bentuk tombol warisan katalog."
}
```

```json
{
  "name": "builder-carousel-basic",
  "shape": "Pembangun pesan terpadu",
  "bytes": "ea02940112200a1e43686f6f7365206f6e65206f66207468652063617264732062656c6f772e1a110a0f4361726f7573656c20666f6f7465723a5d0a2a120c0a0a46697273742063617264321a0a160a03637461120f7b226964223a22636172645f31227d18010a2b120d0a0b5365636f6e642063617264321a0a160a03637461120f7b226964223a22636172645f32227d180110011801",
  "notes": "Carousel dua kartu (masing-masing ber-URL gambar + body + satu tombol balas), body 'Choose one of the cards below.', footer 'Carousel footer'. Membuktikan kompilasi fluent → bentuk carousel katalog; faset gambar kedua kartu ada pada daftar deferred."
}
```

```json
{
  "name": "builder-airich-basic",
  "shape": "Pembangun pesan terpadu",
  "bytes": "8a06200801121c08021a1852696e676b6173616e20686173696c20756e74756b6d752e",
  "notes": "AIRich satu addText('Ringkasan hasil untukmu.') — byte identik dengan vektor ai-rich-basic katalog: namespace builder tidak menambah bentuk apa pun di atas pembangun primitif kaya."
}
```

## Entri B — Pemeriksa status ban (Ban Checker, D-1487-B)

| Kolom | Isi |
|---|---|
| Nama bentuk | Pemeriksa status ban nomor (bukan bentuk pesan — permukaan layanan) |
| Kunci konten publik | (bukan kunci konten) — kelas `BanChecker`, fungsi `checkBan`, normalisasi `normalizeBanCheckNumber` di lapisan layanan |
| Bentuk proto | Tidak ada. Deskripsi tercatat: query status ban sebuah nomor telepon LEWAT API EKSTERNAL; hasil bukan konfirmasi resmi status akun. Endpoint, format permintaan, dan format respons API eksternal itu TIDAK tercatat di mana pun di pohon/spec |
| Aturan generate | Nomor dinormalisasi di batas (digit saja, 7..15 digit sesudah membuang `+`, spasi, tanda pisah, dan sufiks JID/perangkat) dan ditolak terstruktur bila di luar itu. Pemeriksaan berjalan LEWAT PORT yang disuntik pemanggil (`BanCheckProvider`, kontrak v3 sendiri: nomor ternormalisasi → `{ banned: boolean, detail?: string }`); respons provider divalidasi bentuknya dan penolakan provider dibungkus error terstruktur `service/ban-check-*` |
| Status | PARTIAL secara desain: tanpa provider yang disuntik, `check` menolak terstruktur `service/ban-check-no-provider`. Mengarang endpoint/respons API eksternal dilarang; permukaan ini DEFERRED sampai fakta API-nya tercatat |

Tidak ada vektor emas: tidak ada byte wire.

## Entri C — Menu kaya (Rich Menu, D-1487-C)

| Kolom | Isi |
|---|---|
| Nama bentuk | Menu kaya (bukan kunci konten baru) |
| Kunci konten publik | (bukan kunci konten baru) — fungsi `buildRichMenu` / kelas `RichMenuBuilder`, menghasilkan kunci `interactive` yang sudah ada |
| Bentuk proto | Kartu interaktif (field 45): header.title → headerTitle, body.title → bodyText, body.buttons (daftar string) → tombol balas pola katalog (nama `cta`, paramsJson `{"id":"<string tombol itu sendiri>"}` — pilihan desain v3 yang tertulis di sini, bukan fakta donor), footer.text → footerText |
| Aturan generate | Spesifikasi tercatat: `header { disclaimer?, disclaimerText?, title? }`, `body { title, buttons: string[] }` (wajib, tombol 1..32 string tidak kosong), `footer { text, url }` (keduanya wajib bila footer ada; url wajib http(s)). Semua divalidasi di batas dengan error terstruktur `content/rich-menu-*` |
| Faset deferred (tercatat, tanpa bentuk wire tercatat) | `header.disclaimer`/`header.disclaimerText` (tidak ada field tercatat); `footer.url` sebagai footer buka-URL (paramsJson tombol URL tidak tercatat — sama dengan faset Button.addUrl); gambar header opsional (disebut di deskripsi tanpa nama field masukan maupun bentuk wire); kartu carousel di dalam menu kaya (disebut di deskripsi tanpa bentuk masukan tercatat) |
| Syarat relay | Mewarisi keluarga interaktif: node `<biz>` wajib, stempel `messageSecret` wajib, wajib PN (entri 4.3 katalog utama) |
| Syarat kutipan dan sebutan | contextInfo baku |
| Peringatan render | Faset pada daftar deferred tidak terkirim sama sekali pada versi ini — eksplisit pada hasil, bukan senyap |
| Aturan pengalamatan | Wajib bentuk PN penerima (keluarga interaktif) |
| Status vektor | Terverifikasi pada perubahan yang sama — vektor `rich-menu-basic` (hex nyata dari encoder v3 sendiri) |

Vektor:

```json
{
  "name": "rich-menu-basic",
  "shape": "Menu kaya",
  "bytes": "ea025f0a0b0a094d656e75204b617961120f0a0d53656c656374204f7074696f6e1a0b0a09436f6d6d756e69747932320a160a03637461120f7b226964223a224d656e752031227d0a160a03637461120f7b226964223a224d656e752032227d1801",
  "notes": "Spesifikasi berbentuk contoh tercatat, dengan nilai uji netral: header title 'Menu Kaya', body title 'Select Option' dengan tombol ['Menu 1','Menu 2'], footer text 'Community'. Membuktikan pemetaan spesifikasi → bentuk interaktif katalog; disclaimer dan footer.url contoh ada pada daftar deferred."
}
```

<!-- end fragment p2-builder -->

<!-- begin fragment p2-nativeflow -->
# Fragmen Katalog Fase 2 — Native Flow `review_and_pay` + Validator Relay + Pratinjau Tautan (D-1481-I, D-1483-B, D-1481-J)

Status: fragmen untuk digabung koordinator ke `spec/content-catalog.md`.
Sumber fakta tercatat: recon-1481 (D-1481-I: varian bernama
`review_and_pay` — `buildReviewAndPayMessage()` + `sendReviewAndPay()`,
`buttonParamsJson` string/objek dengan guard 64 KB; payload UI
permintaan pembayaran saja, TIDAK menagih/menyelesaikan pembayaran;
D-1481-J: field `videoEndCard` pratinjau tautan + helper
`buildSocialPreview`, sub-fitur minor dari pratinjau tautan yang sudah
ada) dan recon-1483 (D-1483-B: validator relay native-flow — daftar
validasi lengkap di bawah). Bentuk generik native flow SUDAH ada di
katalog utama (entri 4.3); fragmen ini menambah varian tombol +
validator relay + faset pratinjau, bukan bentuk proto baru.

ATURAN fragmen ini (invarian D): builder mengkompilasi HANYA ke bentuk
interaktif (field 45) dan teks diperluas (field 6) yang sudah
terverifikasi di katalog utama lewat encoder bersama
`message-proto.ts`. Faset yang namanya tercatat tetapi bentuk wire-nya
TIDAK tercatat dilaporkan `deferred`/PARTIAL — tidak di-encode dengan
field karangan.

## Entri A — Varian tombol `review_and_pay` (D-1481-I) + validator relay (D-1483-B)

| Kolom | Isi |
|---|---|
| Nama bentuk | Native Flow varian `review_and_pay` (varian tombol dari kartu interaktif native flow) |
| Kunci konten publik | (bukan kunci konten baru) — menghasilkan kunci `interactive` yang sudah ada dengan tepat satu tombol bernama `review_and_pay`; fungsi layanan `buildReviewAndPayMessage` / `sendReviewAndPay` / `prepareNativeFlowMessageForRelay` / `validateReviewAndPayParams` di `src/services/native-flow.ts` |
| Bentuk proto | Kartu interaktif field 45 katalog utama: aliran (field 6 bentuk interaktif) membawa tombol-tombol (field 1: name 1, buttonParamsJson 2), `messageParamsJson` (field 2), `messageVersion` (field 3, bawaan 1 pada encoder v3). Muatan `review_and_pay` adalah JSON di dalam `buttonParamsJson` tombol tunggal itu |
| Aturan generate (builder) | Masukan camelCase v3 divalidasi di batas lalu dipetakan ke muatan snake_case tercatat: `currency` (3 huruf, dinormalisasi huruf besar oleh builder), `reference_id` (wajib, string tidak kosong), `type` (`physical` \| `digital-goods`), `order.items` (tidak kosong; setiap item `{ name?, amount: { value, offset } }`), `order.subtotal` / `order.total_amount` DIHITUNG builder dari item + `tax_amount` + `shipping_amount` − `discount_amount` dengan aritmetika BigInt (pemanggil tidak memasok subtotal/total), `payment_settings` (objek tunggal atau larik; setiap entri `identifier` wajib dan bukan placeholder). Tombol yang dibangun selalu tunggal; `buttonParamsJson` hasil serialisasi wajib lolos guard 64 KB yang sama dengan validator relay (satu fungsi validasi bersama) |
| Aturan validator relay (tercatat recon-1483-B) | `prepareNativeFlowMessageForRelay` menerima pesan bentuk wire/terurai tak dikenal lalu: (1) membuka bungkus `ephemeralMessage` / `viewOnceMessage` / `viewOnceMessageV2` / `viewOnceMessageV2Extension` / `documentWithCaptionMessage` dengan guard sirkular (kunjungan objek + batas kedalaman 16, sejalan classifier media pohon ini); (2) `buttons` wajib tidak kosong; (3) `messageParamsJson` wajib JSON valid, bawaan `'{}'`; (4) `messageVersion` bawaan 1; (5) per tombol: `name` wajib, `buttonParamsJson` string JSON atau objek, guard 64 KB (byte UTF-8), dan hasil urainya wajib objek (bukan larik/null/skalar); (6) khusus tombol `review_and_pay`: wajib tombol TUNGGAL, `currency` 3 huruf, `reference_id` wajib, `type` `physical`/`digital-goods`, `order.items` tidak kosong dengan `amount.value`/`amount.offset` safe-integer dan offset SERAGAM, `subtotal` == jumlah item, `total_amount` == subtotal + pajak + pengiriman − diskon (aritmetika BigInt), `payment_settings` ber-`identifier` wajib dan bukan placeholder |
| Keputusan desain v3 (tertulis di sini, bukan fakta donor) | Nama field pajak/pengiriman/diskon di dalam `order` adalah `tax_amount` / `shipping_amount` / `discount_amount`, masing-masing objek jumlah `{ value, offset }` yang sama bentuknya dengan jumlah item; ketiganya opsional pada muatan relay (bawaan 0) dan offsetnya wajib seragam dengan offset item agar aritmetika sebanding. `total_amount` dibaca dari `order.total_amount`, dengan cadangan `total_amount` tingkat atas muatan. Penjaga placeholder: identifier yang — sesudah trim dan tanpa memandang kapital — termasuk himpunan {`placeholder`, `example`, `test`, `changeme`, `your-identifier`, `your_identifier`, `merchant-id`, `xxx`} atau mengandung kata `placeholder` ditolak. Bentuk terurai v3 (`{ interactive: { buttons: [{ name, paramsJson }], messageParamsJson } }`) diterima validator sebagai adaptasi lokal: `paramsJson` diperlakukan sebagai `buttonParamsJson` |
| Syarat relay | Node `<biz>`: **wajib** dan stempel `messageSecret`: **wajib** — mewarisi entri 4.3 katalog utama (jalur relay pohon ini sudah memasang keduanya; validator di sini adalah gerbang validasi SEBELUM relay, ia tidak mengubah byte pesan). Pesan yang gagal validasi ditolak dengan error terstruktur `content/native-flow-*` / `content/review-pay-*`, tidak direlay setengah-valid |
| Syarat kutipan dan sebutan | contextInfo baku lewat bentuk interaktif |
| Peringatan render | UI-only: varian ini adalah payload UI permintaan pembayaran — library TIDAK menagih, tidak menyelesaikan pembayaran, dan tidak memanggil gerbang pembayaran apa pun. Identifier placeholder yang lolos akan tampil sebagai tujuan pembayaran rusak di penerima; karena itu ditolak di batas |
| Aturan pengalamatan | **Wajib bentuk PN penerima** (mewarisi 4.3) |
| Status vektor | Terverifikasi pada perubahan yang sama — vektor `review-and-pay-basic` (generate: builder → byte; byte yang sama dalam bentuk wire terurai lolos validator relay pada tes yang sama) |

Vektor:

```json
{
  "name": "review-and-pay-basic",
  "shape": "Native Flow varian review_and_pay",
  "bytes": "ea02a004121c0a1a52657669657720796f7572206f7264657220616e64207061792e32ff030af6030a0e7265766965775f616e645f70617912e3037b2263757272656e6379223a22494452222c227265666572656e63655f6964223a224f524445522d323032362d303031222c2274797065223a22706879736963616c222c226f72646572223a7b226974656d73223a5b7b226e616d65223a224b6f706920427562756b222c22616d6f756e74223a7b2276616c7565223a32353030302c226f6666736574223a313030307d7d2c7b226e616d65223a2247756c61204172656e222c22616d6f756e74223a7b2276616c7565223a31353030302c226f6666736574223a313030307d7d5d2c22737562746f74616c223a7b2276616c7565223a34303030302c226f6666736574223a313030307d2c227461785f616d6f756e74223a7b2276616c7565223a343030302c226f6666736574223a313030307d2c227368697070696e675f616d6f756e74223a7b2276616c7565223a31303030302c226f6666736574223a313030307d2c22646973636f756e745f616d6f756e74223a7b2276616c7565223a353030302c226f6666736574223a313030307d2c22746f74616c5f616d6f756e74223a7b2276616c7565223a34393030302c226f6666736574223a313030307d7d2c227061796d656e745f73657474696e6773223a5b7b226964656e746966696572223a226d65726368616e742d303031227d5d7d12027b7d1801",
  "notes": "Hex nyata dari encoder v3 sendiri atas muatan: currency IDR, reference_id ORDER-2026-001, type physical, item Kopi Bubuk 25000/1000 + Gula Aren 15000/1000 (subtotal 40000), pajak 4000, pengiriman 10000, diskon 5000, total 49000, payment_settings identifier merchant-001, body 'Review your order and pay.', messageParamsJson '{}'. Membuktikan builder menghasilkan byte katalog interaktif dan muatan yang sama lolos validator relay."
}
```

## Entri B — Pratinjau tautan sosial + `videoEndCard` (D-1481-J) — PARTIAL

| Kolom | Isi |
|---|---|
| Nama bentuk | Pratinjau tautan (sub-fitur teks diperluas) + faset `videoEndCard` |
| Kunci konten publik | (bukan kunci konten baru) — helper layanan `buildSocialPreview` di `src/services/link-preview.ts`, menghasilkan kunci `extendedText` yang sudah ada |
| Bentuk proto | Teks diperluas field 6 katalog utama: teks 1, matchedText 2 (= URL pratinjau), description 5, title 6, jpegThumbnail 16. Bentuk wire field `videoEndCard` pada bentuk pratinjau TIDAK tercatat di mana pun di pohon/spec — nomor field dan sub-bentuknya tidak dikarang |
| Aturan generate | `buildSocialPreview({ text, url, title?, description?, jpegThumbnail?, videoEndCard? })`: text wajib tidak kosong; url wajib http(s) dan menjadi `matchedText`; title/description/thumbnail mengikuti validasi bentuk teks diperluas yang sudah ada |
| Status PARTIAL (tertulis) | `videoEndCard` divalidasi kehadirannya (nilai tak-null) lalu dilaporkan pada daftar `deferred` hasil dengan kind `videoEndCard` — TIDAK di-encode, karena bentuk wire-nya tidak tercatat. Helper ini PARTIAL sampai fakta bentuk `videoEndCard` tercatat; faset pratinjau lain (text/url/title/description/thumbnail) penuh |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak (mewarisi teks diperluas) |
| Syarat kutipan dan sebutan | contextInfo baku lewat bentuk teks diperluas |
| Peringatan render | Tanpa `videoEndCard` terkirim, pratinjau tampil sebagai pratinjau tautan biasa di penerima — degradasi eksplisit pada hasil, bukan senyap |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi pada perubahan yang sama — vektor `social-preview-basic` (faset ter-encode saja; `videoEndCard` dibuktikan deferred pada tes, bukan pada byte) |

Vektor:

```json
{
  "name": "social-preview-basic",
  "shape": "Pratinjau tautan sosial",
  "bytes": "326b0a244c6968617420696e692068747470733a2f2f6578616d706c652e636f6d2f70726f64756b121a68747470733a2f2f6578616d706c652e636f6d2f70726f64756b2a184465736b72697073692070726f64756b20636f6e746f682e320d50726f64756b20436f6e746f68",
  "notes": "Teks 'Lihat ini https://example.com/produk', matchedText URL yang sama, title 'Produk Contoh', description 'Deskripsi produk contoh.'. Membuktikan pemetaan helper → bentuk teks diperluas katalog tanpa field tambahan."
}
```

<!-- end fragment p2-nativeflow -->

<!-- begin fragment p2-stickers -->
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

<!-- end fragment p2-stickers -->

<!-- begin fragment p2-relay -->
# Fragmen Katalog Fase 2 — Relay Set (D-1487-L..Q + 2 minor)

Status: fragmen untuk digabung koordinator ke `spec/content-catalog.md`.
Sumber deskripsi tercatat: laporan farm MEGA-1486 — untuk keenam kelas
ini yang tercatat HANYA nama permukaan + deskripsi perilaku satu baris:
(L) `broadcastJidList` — relay ke daftar JID broadcast;
(M) `normalizeAudio` — normalisasi loudness audio;
(N) keep/unkeep — keep-in-chat;
(O) `sendLocationButtonCard` — kartu tombol lokasi;
(P) `sendViewOnceText` — teks sekali lihat;
(Q) sticker reaction (minor) — reaksi stiker.
Minor tanpa huruf: `footerAudio` dan product-header — keduanya oleh
pencatatnya sendiri ditandai tidak dirender klien saat ini / butuh
katalog bisnis asli, nilai delta rendah.

ATURAN fragmen ini (invarian D): TIDAK ADA bentuk wire baru yang
dikarang. Setiap kelas dibangun HANYA di atas bentuk yang SUDAH
terverifikasi di katalog utama (teks, lokasi field 5, interaktif
field 45, reaksi field 46, pengubah view-once Bagian 4.5) lewat encoder
bersama `message-proto.ts` / `content.ts`, ATAU berjalan lewat PORT yang
disuntik pemanggil bila mesin/bentuknya tidak tercatat (pola yang sama
dengan pemeriksa ban fragmen p2-builder entri B). Faset yang bentuknya
tidak tercatat dinyatakan PARTIAL/DEFERRED tertulis per kelas — tidak
di-encode dengan field karangan dan tidak dibuang senyap.

Modul implementasi: `src/services/relay-extras.ts`.
Tes: `test/phase2-relay.test.mjs`.

## Entri L — Relay daftar broadcast (D-1487-L)

| Kolom | Isi |
|---|---|
| Nama bentuk | Relay daftar broadcast (bukan kunci konten baru) |
| Kunci konten publik | (bukan kunci konten) — kelas `BroadcastRelay`, fungsi `broadcastJidList`, validator `validateBroadcastJidList` di lapisan layanan |
| Bentuk proto | Tidak ada bentuk baru: konten apa pun dari gabungan konten yang sudah terverifikasi, dibangun SATU KALI lewat `buildOutgoing` (paritas generate↔relay invarian D), lalu diserahkan per-JID lewat port pengirim yang disuntik pemanggil (`BroadcastRelaySender`, kontrak yang sama dengan `BuilderSender`) |
| Aturan generate | Daftar JID wajib larik 1..256 entri (`MAX_BROADCAST_JIDS`, batas lokal v3); setiap entri wajib string yang terklasifikasi `broadcast` oleh `classifyAddress` (domain `broadcast` tercatat di audit string protokol); entri duplikat diruntuhkan menjaga urutan (keputusan lokal v3, tertulis di sini); daftar kosong / entri non-broadcast / konten yang gagal dibangun ditolak terstruktur `service/broadcast-*` / error encoder apa adanya SEBELUM pengiriman apa pun |
| Syarat relay | Mengikuti bentuk konten: keluarga interaktif mewarisi node `<biz>` + stempel `messageSecret` dari `buildOutgoing`. Kegagalan per-JID TIDAK menghentikan JID lain: hasil melaporkan `delivered` dan `failures` (jid + kode + pesan) secara eksplisit; tanpa port pengirim, relay menolak terstruktur `service/broadcast-no-sender` |
| Syarat kutipan dan sebutan | contextInfo baku lewat bentuk konten |
| Peringatan render | Stanza siaran khusus (mis. daftar siaran sebagai satu stanza) TIDAK tercatat — permukaan ini adalah relay per-JID lewat pipa kirim biasa, dan itu dinyatakan apa adanya |
| Aturan pengalamatan | Setiap sasaran wajib alamat broadcast; bentuk lain ditolak, bukan diteruskan senyap |
| Status vektor | Terverifikasi pada perubahan yang sama — vektor `broadcast-relay-text-basic` (byte konten yang direlay, dari encoder v3 sendiri) |

Vektor:

```json
{
  "name": "broadcast-relay-text-basic",
  "shape": "Relay daftar broadcast",
  "bytes": "0a0a48616c6f2064756e6961",
  "notes": "Konten teks tetap 'Halo dunia' dibangun satu kali lewat buildOutgoing untuk direlay ke daftar broadcast uji — byte identik dengan vektor text-conversation-basic katalog utama: relay tidak menambah pembungkus apa pun."
}
```

## Entri M — Normalisasi loudness audio (D-1487-M)

| Kolom | Isi |
|---|---|
| Nama bentuk | Normalisasi loudness audio (bukan bentuk pesan — permukaan layanan) |
| Kunci konten publik | (bukan kunci konten) — kelas `AudioNormalizer`, fungsi `normalizeAudioWith`, validator `validateAudioNormalizeParams` di lapisan layanan |
| Bentuk proto | Tidak ada. Deskripsi tercatat hanya: normalisasi loudness audio. Mesin pemroses (algoritma pengukuran/gain, perkakas eksternal) TIDAK tercatat di mana pun di pohon/spec |
| Aturan generate | Parameter adalah kontrak lokal v3 (tertulis di sini, bukan fakta donor): `targetLufs` bawaan -16, wajib finite pada rentang -60..0 LUFS; `truePeakDbtp` bawaan -1, wajib finite pada -20..0 dBTP; `loudnessRangeLu` opsional, wajib finite pada 1..50 LU bila ada. Audio masukan wajib `Uint8Array` tidak kosong. Pemrosesan berjalan LEWAT PORT yang disuntik pemanggil (`AudioNormalizeProcessor`: byte audio + parameter tervalidasi → byte audio); keluaran port divalidasi (wajib `Uint8Array` tidak kosong) dan kegagalan port dibungkus `service/audio-normalize-*` |
| Status | PARTIAL secara desain: tanpa prosesor yang disuntik, normalisasi menolak terstruktur `service/audio-normalize-no-processor`. Mengarang mesin loudness dilarang; permukaan pemroses DEFERRED sampai fakta mesinnya tercatat. Parameter tervalidasi di atas ditegakkan sekarang juga |

Tidak ada vektor emas: tidak ada byte wire.

## Entri N — Keep / unkeep keep-in-chat (D-1487-N)

| Kolom | Isi |
|---|---|
| Nama bentuk | Keep-in-chat (bukan bentuk pesan pada permukaan ini) |
| Kunci konten publik | (bukan kunci konten) — kelas `KeepInChat`, fungsi `keepInChat` / `unkeepInChat` di lapisan layanan |
| Bentuk proto | TIDAK TERCATAT di pohon ini: tidak ada field aksi app-state untuk keep pada tabel `SYNC_ACTION_FIELD`, tidak ada tipe pesan protokol keep pada encoder, dan tidak ada tata letak stanza keep yang terverifikasi. Karena itu TIDAK ada byte yang dibangun modul ini |
| Aturan generate | Kunci pesan sasaran divalidasi penuh di batas (chat + id wajib string tidak kosong; participant/fromMe divalidasi bentuknya bila ada) dengan error terstruktur `service/keep-in-chat-*`. Operasi berjalan LEWAT PORT yang disuntik pemanggil (`KeepInChatPort.setKept({ key, keep })`, kontrak lokal v3); kegagalan port dibungkus terstruktur |
| Status | PARTIAL secara desain: tanpa port, `keepMessage`/`unkeepMessage` menolak terstruktur `service/keep-in-chat-no-port`. Bentuk wire keep-in-chat = DEFERRED sampai tercatat; mengarang field app-state / tipe protokol dilarang |

Tidak ada vektor emas: tidak ada byte wire yang dibangun.

## Entri O — Kartu tombol lokasi (D-1487-O)

| Kolom | Isi |
|---|---|
| Nama bentuk | Kartu tombol lokasi (komposit dua bentuk terverifikasi) |
| Kunci konten publik | (bukan kunci konten baru) — fungsi `buildLocationButtonCard` / `sendLocationButtonCard`, menghasilkan kunci `location` lalu `interactive` yang sudah ada |
| Bentuk proto | Pesan lokasi (field 5, entri Lokasi katalog utama) diikuti kartu interaktif (field 45): headerTitle = nama lokasi, bodyText = bodyText pemanggil atau alamat atau nama, footerText opsional, satu tombol balas pola katalog (nama `cta`, paramsJson `{"id":"<buttonId>"}` — pola yang sama dengan fragmen p2-builder) |
| Aturan generate | Koordinat divalidasi oleh encoder lokasi bersama (finite + rentang bumi); `buttonId` bawaan `open-location`, wajib string tidak kosong bila ada; kartu tanpa teks apa pun ditolak oleh validasi interaktif bersama. Masukan rusak ditolak terstruktur sebelum encode |
| Faset deferred (tercatat sebagai gagasan, tanpa bentuk wire tercatat) | Lokasi sebagai HEADER satu pesan interaktif tunggal (header lokasi pada bentuk native flow) — bentuknya tidak tercatat di katalog utama, jadi TIDAK di-encode; permukaan ini mengirim lokasi + kartu sebagai dua pesan berurutan dan menyatakannya pada daftar `deferred` hasil |
| Syarat relay | Lokasi: tidak ada syarat khusus. Kartu: mewarisi keluarga interaktif — node `<biz>` wajib, stempel `messageSecret` wajib, wajib PN |
| Syarat kutipan dan sebutan | contextInfo baku lewat kedua bentuk |
| Peringatan render | Faset deferred tidak terkirim sama sekali pada versi ini — eksplisit pada hasil, bukan senyap |
| Aturan pengalamatan | Lokasi mengikuti mode chat; kartu wajib bentuk PN penerima (keluarga interaktif) |
| Status vektor | Terverifikasi pada perubahan yang sama — vektor `location-card-location-basic` dan `location-card-card-basic` (hex nyata dari encoder v3 sendiri) |

Vektor:

```json
{
  "name": "location-card-location-basic",
  "shape": "Kartu tombol lokasi",
  "bytes": "2a2209cdcccccccccc18c0115470784144b45a401a054d6f6e617322074a616b61727461",
  "notes": "Pesan lokasi Monas (-6.2, 106.816666, nama 'Monas', alamat 'Jakarta') — byte identik dengan vektor location-basic katalog utama."
}
```

```json
{
  "name": "location-card-card-basic",
  "shape": "Kartu tombol lokasi",
  "bytes": "ea02410a070a054d6f6e617312090a074a616b617274611a080a064c6f6b61736932210a1d0a0363746112167b226964223a226f70656e2d6c6f636174696f6e227d1801",
  "notes": "Kartu pendamping: headerTitle 'Monas', bodyText 'Jakarta', footerText 'Lokasi', satu tombol cta {\"id\":\"open-location\"}. Membuktikan kompilasi spesifikasi → bentuk interaktif katalog tanpa field header lokasi karangan."
}
```

## Entri P — Teks sekali lihat (D-1487-P)

| Kolom | Isi |
|---|---|
| Nama bentuk | Teks sekali lihat (pengubah view-once atas teks percakapan) |
| Kunci konten publik | (bukan kunci konten baru) — fungsi `buildViewOnceText` / `sendViewOnceText`, menghasilkan byte bentuk teks dengan pengubah view-once Bagian 4.5 katalog utama |
| Bentuk proto | Persis pengubah sekali lihat katalog utama: pesan dalam (teks percakapan field 1) pada field 1 pembungkus; varian V1 field pesan 37, V2 field 55, ekstensi V2 field 59. Bawaan permukaan ini: V2 |
| Aturan generate | Teks wajib string tidak kosong (ditolak terstruktur oleh encoder bersama); versi wajib salah satu `v1`/`v2`/`v2ext` bila ada, selain itu ditolak `content/view-once-text-invalid-version` |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak. Paritas: byte dibangun oleh `buildMessageProto` yang sama dengan jalur relay |
| Syarat kutipan dan sebutan | Tidak ada pada bentuk teks dasar ini |
| Peringatan render | Mengikuti pengubah view-once katalog utama |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `viewonce-text-v2-basic` (byte identik dengan vektor `viewonce-v2-basic` katalog utama) |

Vektor:

```json
{
  "name": "viewonce-text-v2-basic",
  "shape": "Teks sekali lihat",
  "bytes": "ba03100a0e0a0c53656b616c69206c69686174",
  "notes": "Teks tetap 'Sekali lihat' dengan pengubah view-once V2 — byte identik dengan vektor viewonce-v2-basic katalog utama; parse membuka pembungkus dan mengembalikan teks yang sama."
}
```

## Entri Q — Reaksi stiker (D-1487-Q, minor)

| Kolom | Isi |
|---|---|
| Nama bentuk | Reaksi stiker (reaksi atas pesan stiker) |
| Kunci konten publik | (bukan kunci konten baru) — fungsi `buildStickerReaction` / `sendStickerReaction`, menghasilkan kunci `reaction` yang sudah ada |
| Bentuk proto | Persis bentuk Reaksi katalog utama (field 46): key 1 (kunci pesan — pada permukaan ini kunci pesan STIKER sasaran), text 2, senderTimestampMs 4. TIDAK ada bentuk reaksi-stiker terpisah yang tercatat di mana pun, jadi tidak ada field tambahan yang dikarang |
| Aturan generate | Kunci sasaran wajib lengkap dan tervalidasi oleh encoder reaksi bersama (chat + id); text (emoji) wajib string tidak kosong. Validasi tambahan permukaan ini: kunci wajib membawa id pesan stiker sasaran — library tidak dapat memverifikasi tipe pesan sasaran dari kunci saja, dan itu dinyatakan apa adanya |
| Syarat relay | Node `<biz>`: tidak. Stempel: tidak. Bukan pesan store penuh (mengikuti entri Reaksi) |
| Syarat kutipan dan sebutan | Kunci sasaran adalah referensi penuh, divalidasi bentuknya |
| Peringatan render | — |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi — vektor `sticker-reaction-basic` (byte identik dengan vektor `reaction-basic` katalog utama atas kunci uji yang sama) |

Vektor:

```json
{
  "name": "sticker-reaction-basic",
  "shape": "Reaksi stiker",
  "bytes": "f202480a390a1536323831313140732e77686174736170702e6e657410001a074d53474b455931221536323832323240732e77686174736170702e6e65741204f09f918d2080d095ffbc31",
  "notes": "Reaksi emoji atas kunci uji tetap katalog (chat 628111@s.whatsapp.net, id MSGKEY1, participant 628222@s.whatsapp.net, cap waktu 1700000000000) — byte identik dengan vektor reaction-basic: reaksi stiker tidak menambah bentuk apa pun di atas bentuk reaksi."
}
```

## Minor tanpa huruf 1 — footerAudio (DEFERRED)

| Kolom | Isi |
|---|---|
| Nama bentuk | Audio kaki pesan (footer audio) |
| Status | **DEFERRED penuh.** Yang tercatat hanya nama + catatan pencatatnya sendiri bahwa bentuk ini tidak dirender klien saat ini. Tidak ada field footer-audio pada bentuk audio (field 8) maupun bentuk lain di katalog utama, dan tidak ada tata letak tercatat. Fungsi `buildFooterAudio` pada modul menolak terstruktur `content/footer-audio-unrecorded` — penolakan eksplisit, bukan stub senyap dan bukan field karangan |

Tidak ada vektor emas: tidak ada byte yang dibangun.

## Minor tanpa huruf 2 — product-header (DEFERRED)

| Kolom | Isi |
|---|---|
| Nama bentuk | Produk sebagai header pesan (product header) |
| Status | **DEFERRED penuh.** Yang tercatat hanya nama + catatan pencatatnya bahwa bentuk ini butuh katalog bisnis asli. Bentuk Produk katalog utama (field 30) adalah pesan produk utuh, BUKAN header pada pesan lain; tidak ada field header-produk tercatat pada bentuk interaktif maupun bentuk lain. Fungsi `buildProductHeader` pada modul menolak terstruktur `content/product-header-unrecorded` — penolakan eksplisit, bukan stub senyap. (Mengirim pesan produk utuh tetap bisa lewat kunci `product` yang sudah terverifikasi.) |

Tidak ada vektor emas: tidak ada byte yang dibangun.

<!-- end fragment p2-relay -->

<!-- begin fragment p2-runtime -->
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

<!-- end fragment p2-runtime -->

<!-- begin fragment p2-voip -->
# Fragmen Katalog Fase 2 — VoIP (D-1488-A) + Voice Recognition (D-1488-B) + Username (D-1488-C)

Fragmen ini adalah entri katalog untuk delta D-1488-A/B/C sesuai aturan
Fase 2: entri + vektor ditulis SEBELUM implementasi, dan koordinator
menggabungkannya ke `spec/content-catalog.md`. Jangan mengedit
content-catalog.md dari fragmen ini.

## Kejujuran bentuk (wajib dibaca sebelum memakai entri ini)

Fakta tercatat untuk ketiga delta ini sangat tipis. Dokumen recon
run-1487 (bagian D-1488) hanya mencatat:

- D-1488-A: ada permukaan VoIP dengan komponen bernama wasm-engine,
  relay-transport, signaling, dan audio/video feeder, plus ekspor
  subpath `./voip`. Di pohon ini, satu-satunya fakta wire panggilan
  yang tercatat adalah yang sudah terimplementasi di
  `src/services/calls.ts`: stanza `<call>` dengan anak per-transisi
  (offer, accept, reject, terminate, …) yang masing-masing membawa
  atribut `call-id`, kehadiran anak `<video>` menandai panggilan
  video, dan stanza reject persis
  `<call from="<diri>" to="<pemanggil>"><reject call-id call-creator count="0"/></call>`
  yang dikirim lewat `query` dan divalidasi `assertIqOk`.
- D-1488-B: hanya NAMA "voice-recognition". Tidak ada bentuk wire,
  nama stanza, nama field, atau batas apa pun yang tercatat.
  (Tumpang tindih yang mungkin dengan D-1481-F tidak tercatat
  bentuknya di recon-1487; fragmen ini hanya memakai fakta
  recon-1487.)
- D-1488-C: ada protokol username berbasis USync + utils. Pola USync
  yang tercatat di pohon adalah pola `src/services/contacts.ts`:
  iq `get` ke server, xmlns `usync`, anak `<usync>` dengan atribut
  `context="interactive" mode="query" sid last="true" index="0"`,
  berisi `<query>` dengan satu elemen bernama protokol dan `<list>`
  berisi elemen `<user jid="…">`; jawaban membawa `<usync><list>`
  berisi `<user>` per pengguna; satu query memuat maks 256 pengguna.
  Elemen protokol untuk username adalah elemen contact tercatat
  (HB-795 addendum 94): `<contact type="lid"/>` pada query dan
  `<contact username=… pin=…>` pada jawaban — menggantikan
  penurunan pola `<username/>` yang dipakai sebelum fakta itu
  tercatat.

Karena itu:

- D-1488-A: yang DIBANGUN adalah lapisan signaling di atas fakta
  tercatat calls.ts (parse transisi + reject yang persis tercatat +
  registry panggilan lokal berbatas) dan KONTRAK PORT LOKAL untuk
  relay transport, feeder audio/video, dan mesin media — port adalah
  antarmuka suntikan yang didefinisikan modul ini, BUKAN klaim
  protokol relay atau format paket media. Konstruksi stanza
  offer/accept/terminate keluar, protokol wire relay, format frame
  media, dan implementasi mesin media (wasm atau lainnya) =
  **DEFERRED** (bentuk wire tidak tercatat); permukaan keluar yang
  belum tercatat melempar error terstruktur `voip/deferred-wire-shape`
  alih-alih mengarang stanza.
- D-1488-B: yang DIBANGUN hanya permukaan port mesin suntikan lokal
  (validasi masukan audio + validasi hasil mesin). Segala bentuk
  wire/protokol voice recognition = **DEFERRED** total.
- D-1488-C: query username dibangun mengikuti pola USync tercatat
  dengan elemen protokol contact tercatat (HB-795 addendum 94).
  Validasi format menerapkan aturan tercatat donor (4–30, awalan
  huruf, pin 4 digit) sebagai penjaga LOKAL. Operasi Mex username
  mempunyai id tercatat di balik transport fail-closed;
  menetapkan/mengklaim username (set/claim) = **DEFERRED** pada
  bentuk variabelnya — id tercatat, bentuk variabel tidak.

Vektor emas di fragmen ini adalah hex nyata dari encoder codec pohon
sendiri atas masukan uji tetap, dihitung SEBELUM modul ditulis, dan
lulus uji di `test/phase2-voip.test.mjs`.

---

## D-1488-A — VoIP calling stack

### Stanza reject panggilan (tercatat, sudah ada di calls.ts)

| Kolom | Isi |
|---|---|
| Nama bentuk | call reject stanza (recorded) |
| Kunci konten publik | (bukan kunci konten) — `CallsService.buildRejectNode` / `rejectCall` di `src/services/calls.ts`; lapisan signaling baru `VoipSignalingService.rejectCall` di `src/services/voip.ts` mendelegasikan ke bentuk yang sama persis |
| Bentuk proto | Node biner: `<call from="<jid diri>" to="<jid pemanggil>">` dengan satu anak `<reject call-id="…" call-creator="<jid pemanggil>" count="0"/>` |
| Aturan generate | jid diri wajib diketahui dari creds sesi (tanpa itu `service/not-authenticated` dari calls.ts); call-id dan pemanggil wajib string tidak kosong di lapisan signaling |
| Syarat relay | Pengiriman lewat `SessionPort.query`; jawaban divalidasi `assertIqOk` (pola tercatat calls.ts) |
| Syarat kutipan dan sebutan | Tidak berlaku |
| Peringatan render | Ini SATU-SATUNYA stanza keluar panggilan yang bentuknya tercatat; offer/accept/terminate keluar TIDAK dibangun (DEFERRED) |
| Aturan pengalamatan | `to` = jid pemanggil; `call-creator` = jid pemanggil |
| Status vektor | Terverifikasi — vektor `call-reject-basic` |

Vektor (jid diri tetap 628111@s.whatsapp.net, pemanggil tetap
628111@s.whatsapp.net, call-id tetap 'call-1'; hex = encodeNode codec
pohon):

```json
{
  "name": "call-reject-basic",
  "shape": "call reject stanza (recorded)",
  "bytes": "00f8066406faff036281110311faff0362811103f801f807ed0068fc0663616c6c2d3147faff0362811103412d",
  "notes": "Membuktikan bentuk reject tercatat tidak berubah oleh lapisan signaling baru: node yang dibangun VoipSignalingService/CallsService untuk masukan ini mengenkode ke byte yang identik."
}
```

### Transisi panggilan masuk (parse, tercatat di calls.ts)

| Kolom | Isi |
|---|---|
| Nama bentuk | inbound call transition parse (recorded pattern) |
| Kunci konten publik | (bukan kunci konten) — fungsi `parseCallTransitions` di `src/services/voip.ts` |
| Bentuk proto | Bukan bentuk keluar: parser atas stanza `<call from="…">` — setiap anak elemen adalah satu transisi: `status` = tag anak, `callId` = atribut `call-id` anak, `video` = true bila transisi punya anak `<video>`. Anak tanpa `call-id` dan stanza tanpa `from` bukan transisi (pola persis `CallsService.handleCallNode`) |
| Aturan generate | Tidak berlaku (parser); input bukan node / tanpa from menghasilkan daftar kosong, tidak pernah melempar pada data peer |
| Syarat relay | Tidak berlaku |
| Syarat kutipan dan sebutan | Tidak berlaku |
| Peringatan render | Tag transisi diteruskan apa adanya (offer/accept/reject/terminate adalah contoh tercatat; tag lain tidak ditolak dan tidak dikarang artinya) |
| Aturan pengalamatan | `from` stanza adalah pihak lawan |
| Status vektor | Terverifikasi — vektor `call-offer-parse` (hex node offer tetap di-decode codec pohon lalu di-parse) |

Vektor (stanza `<call from="628111@s.whatsapp.net">` dengan anak
`<offer call-id="call-9" call-creator="628111@s.whatsapp.net">` yang
membawa anak `<video/>`):

```json
{
  "name": "call-offer-parse",
  "shape": "inbound call transition parse (recorded pattern)",
  "bytes": "00f8046406faff0362811103f801f806ec1c68fc0663616c6c2d3947faff0362811103f801f80159",
  "notes": "Decode hex ini dengan codec pohon menghasilkan stanza offer; parseCallTransitions atasnya menghasilkan tepat satu transisi { from: '628111@s.whatsapp.net', callId: 'call-9', status: 'offer', video: true }."
}
```

### Transisi panggilan masuk — parse diperkaya (Batch C 3.0.6, tercatat dari referensi paritas)

| Kolom | Isi |
|---|---|
| Nama bentuk | inbound call event parse (enriched, recorded) |
| Kunci konten publik | (bukan kunci konten) — fungsi `parseCallEvents` + `callStatusFromNode`, tipe `CallEvent` di `src/services/calls.ts` |
| Bentuk proto | Bukan bentuk keluar: parser atas stanza `<call from="…" t="…" offline?>` — setiap anak ber-`call-id` adalah satu event: `chatId` = `from` stanza; `from` = atribut `from` anak, else `call-creator` anak, else pengirim stanza; `callerPn` = atribut `caller_pn` anak; `date` = atribut `t` stanza (detik) sebagai Date (absen bila `t` tak terpakai); `offline` = kehadiran atribut `offline` stanza |
| Normalisasi status | `offer`/`offer_notice` → `offer`; `terminate` dengan `reason="timeout"` → `timeout`, `terminate` lain → `terminate`; `preaccept`/`transport`/`relaylatency`/`reject`/`accept` diteruskan; tag lain → `ringing` |
| Field khusus status | `relaylatency`: `latencyMs` dari atribut `latency`, else `latency_ms`, else `latency-ms` anak (angka finite saja). `offer`: `isVideo` bila ada anak `<video>`; `isGroup` bila `type="group"` atau ada `group-jid`; `groupJid` = atribut `group-jid`. Event sesudah offer mewarisi fakta offer dari panggilan terlacak (cache offer tercatat) — pewarisan itu hidup di state machine, bukan parser |
| Aturan generate | Tidak berlaku (parser); input bukan node / tanpa from menghasilkan daftar kosong, tidak pernah melempar pada data peer |
| Status vektor | Terverifikasi oleh uji normalisasi per-status di `test/fix306-voip.test.mjs` (tanpa vektor byte — bentuk parse) |

### ACK stanza panggilan (Batch C 3.0.6, tercatat)

| Kolom | Isi |
|---|---|
| Nama bentuk | call stanza ack (recorded) |
| Kunci konten publik | (bukan kunci konten) — fungsi `buildCallAckNode` di `src/services/calls.ts`; dikirim `CallsService` untuk setiap stanza `<call>` yang terproses |
| Bentuk proto | Node biner `<ack class="call" id="<id stanza>" to="<pengirim stanza>"/>`; atribut `type`/`participant`/`recipient` stanza diteruskan bila ada (pola ack tercatat pohon — pola notifikasi dengan kelas stanza sendiri; ack 2.x untuk stanza yang ditangani selalu dibangun dari id/from/tag stanza) |
| Aturan generate | Dikirim sesudah stanza diproses (finally — stanza yang gagal parse pun di-ack, karena stanza tanpa ack dikirim ulang server); stanza tanpa `from` atau tanpa `id` tidak di-ack (tidak ada alamat/id untuk dijawab); kegagalan kirim ditelan — ack yang gagal adalah penjaga redeliver yang terlewat, bukan crash |
| Aturan pengalamatan | `to` = pengirim stanza; `class` = `call` |
| Status vektor | Terverifikasi — vektor `call-ack-basic` |

Vektor (stanza `<call from="628111@s.whatsapp.net" id="S1" participant="628222@s.whatsapp.net">` dengan anak offer; hex = encodeNode codec pohon atas node ack):

```json
{
  "name": "call-ack-basic",
  "shape": "call stanza ack (recorded)",
  "bytes": "00f8091b156408fc02533111faff036281110305faff0362822203",
  "notes": "Node ack yang dibangun buildCallAckNode untuk stanza ini: <ack class=\"call\" id=\"S1\" to=\"628111@s.whatsapp.net\" participant=\"628222@s.whatsapp.net\"/>."
}
```

### Pembuatan link panggilan (Batch C 3.0.6, tercatat)

| Kolom | Isi |
|---|---|
| Nama bentuk | call link creation (recorded) |
| Kunci konten publik | (bukan kunci konten) — `CallsService.createCallLink`, `buildCallLinkNode`, `buildCallLinkUrl`, `parseCallLink`, konstanta `CALL_LINK_AUDIO_PREFIX` / `CALL_LINK_VIDEO_PREFIX` di `src/services/calls.ts` |
| Bentuk proto | Stanza `<call to="@call">` (id diisi facade) dengan satu anak `<link_create media="audio"\|"video">`; varian event membawa anak `<event start_time="<epoch detik>"/>` di dalam `link_create`. Jawaban: anak `<link_create token="…">` |
| Aturan generate | `media` wajib `audio`/`video`; `start_time` angka positif finite (detik, di-trunc ke integer); token jawaban wajib string tidak kosong — selain itu `service/invalid-response`; jawaban iq error divalidasi `assertIqOk` seperti reject |
| Syarat relay | Pengiriman lewat `SessionPort.query` |
| URL | Token dilengkapi prefix tercatat: audio `https://call.whatsapp.com/voice/`, video `https://call.whatsapp.com/video/`; `parseCallLink` membalik URL menjadi { kind, token } (token kosong / mengandung spasi / garis miring = bukan link) |
| Status vektor | Terverifikasi — vektor `call-link-create-video-event` + `call-link-create-audio` |

Vektor (hex = encodeNode codec pohon atas node yang dibangun `buildCallLinkNode` sebelum facade mengisi id):

```json
{
  "name": "call-link-create-video-event",
  "shape": "call link creation (recorded)",
  "bytes": "00f8046411fc054063616c6cf801f804fc0b6c696e6b5f6372656174653759f801f803fc056576656e74fc0a73746172745f74696d65ff051893456000",
  "notes": "buildCallLinkNode('video', 1893456000): <call to=\"@call\"><link_create media=\"video\"><event start_time=\"1893456000\"/></link_create></call>."
}
```

```json
{
  "name": "call-link-create-audio",
  "shape": "call link creation (recorded)",
  "bytes": "00f8046411fc054063616c6cf801f803fc0b6c696e6b5f63726561746537a1",
  "notes": "buildCallLinkNode('audio'): <call to=\"@call\"><link_create media=\"audio\"/></call>."
}
```

### Mesin keadaan panggilan lokal (Batch C 3.0.6, LOKAL)

| Kolom | Isi |
|---|---|
| Nama bentuk | local call state machine (local) |
| Kunci konten publik | (bukan kunci konten) — kelas `VoipSignalingService` (method `callState` / `callHistory`, event bus `call.state`, tipe `TrackedCall` / `CallPhase`) + helper wiring `registerCallServices` di `src/services/voip.ts` |
| Bentuk proto | Tidak ada — mesin keadaan LOKAL di atas parse tercatat: korelasi per call-id; fase `ringing` → `accepted` (accept) / `rejected` (reject, termasuk reject keluar yang tercatat) / `missed` (terminate/timeout sebelum dijawab, atau jendela dering kedaluwarsa) / `ended` (terminate/timeout sesudah dijawab) |
| Aturan generate | Stempel lokal `startedAt`/`answeredAt`/`endedAt` + `durationMs` (endedAt − answeredAt, atau − startedAt bila tak pernah dijawab) dari jam suntikan (non-finite → jam dinding). Timer missed-call per panggilan berdering: dimiliki service, dibersihkan saat fase terminal / eviksi registry / dispose (dispose → 0 timer); jendela bawaan 60.000 ms (LOKAL, dapat diatur, 0 = mati). Riwayat transisi per panggilan terbatas 16 entri; riwayat panggilan berakhir terbatas 100 (keduanya invarian A). Transisi terlambat untuk panggilan terminal dicatat di riwayat tanpa membangkitkan fase/timer; offer baru atas id yang sama memulai record baru. Event `call.state` ternormalisasi di bus opsional sesudah setiap transisi teraplikasi |
| Peringatan render | Fase/durasi/timer adalah pembukuan lokal v3 untuk host; ia BUKAN klaim protokol — satu-satunya bentuk wire di permukaan ini tetap parse tercatat + stanza reject tercatat |
| Status vektor | Terverifikasi oleh uji state machine di `test/fix306-voip.test.mjs` (tanpa vektor byte — tidak ada bentuk byte lokal) |

### Registry panggilan + kontrak port relay/feeder/mesin media (LOKAL)

| Kolom | Isi |
|---|---|
| Nama bentuk | voip local ports + call registry (local) |
| Kunci konten publik | (bukan kunci konten) — kelas `VoipSignalingService`, `MediaFeeder`, antarmuka `VoipRelayTransportPort`, `VoipMediaEnginePort`, `VoipFrameSourcePort`, konstanta `MAX_TRACKED_CALLS`, `MAX_CALL_FRAME_BYTES`, `VOIP_DEFERRED_WIRE_SURFACES` di `src/services/voip.ts` |
| Bentuk proto | Tidak ada. Frame media adalah `Uint8Array` buram (opaque) yang diteruskan apa adanya dari sumber suntikan ke relay suntikan; TIDAK ada tata letak byte, header, atau codec yang didefinisikan modul ini |
| Aturan generate | Registry per instance berbatas `MAX_TRACKED_CALLS` = 1000 (BoundedMap pohon, eviksi LRU). Feeder: frame wajib Uint8Array tidak kosong dan ≤ `MAX_CALL_FRAME_BYTES` = 1.048.576 byte (batas LOKAL); frame di luar itu ditolak `voip/frame-too-large` / `voip/invalid-frame` SEBELUM menyentuh relay; jumlah frame per sesi pump dibatasi pemanggil (batas keras lokal 10.000, disanitasi). Mesin media hanya dipanggil lewat port (`startCall`/`stopCall`) — modul ini tidak memuat mesin apa pun |
| Syarat relay | Relay adalah port suntikan pemanggil; kegagalan relay diteruskan sebagai error terstruktur `voip/relay-failed` |
| Syarat kutipan dan sebutan | Tidak berlaku |
| Peringatan render | Kontrak port ini adalah desain lokal v3 untuk memungkinkan implementasi wire kelak dipasang tanpa mengubah permukaan signaling; ia BUKAN protokol relay tercatat |
| Aturan pengalamatan | Per callId + peer dari registry signaling |
| Status vektor | Terverifikasi oleh uji kontrak port/feeder/registry di `test/phase2-voip.test.mjs` (tanpa vektor byte — tidak ada bentuk byte lokal yang didefinisikan) |

### Permukaan VoIP DEFERRED (bentuk wire tidak tercatat)

| Kolom | Isi |
|---|---|
| Nama bentuk | voip deferred wire surfaces |
| Kunci konten publik | (bukan kunci konten) — konstanta `VOIP_DEFERRED_WIRE_SURFACES` + method `offerCall` / `acceptCall` / `terminateCall` pada `VoipSignalingService` yang melempar `voip/deferred-wire-shape` |
| Bentuk proto | TIDAK ADA — tidak tercatat: (1) konstruksi stanza offer/accept/terminate keluar; (2) protokol wire relay transport (alamat, handshake, format paket); (3) format frame audio/video dan negosiasi codec; (4) implementasi mesin media (wasm-engine yang dinamai recon adalah nama komponen donor, bukan fakta wire) |
| Aturan generate | Method keluar yang belum tercatat selalu melempar error terstruktur; tidak ada stanza yang dikarang |
| Status vektor | Terverifikasi oleh uji deferred di `test/phase2-voip.test.mjs` |
| Status Batch C (3.0.6) | Yang kini TERBANGUN di atas fakta tercatat dan TIDAK lagi deferred: parse transisi diperkaya + normalisasi status, ACK stanza panggilan, pembuatan link panggilan, dan mesin keadaan panggilan lokal (lihat empat entri di atas). Yang TETAP deferred persis seperti sebelumnya: stanza offer/accept/terminate keluar, protokol wire relay, format frame + negosiasi codec, implementasi mesin media — media plane tetap port suntikan host |

---

## D-1488-B — Voice recognition (permukaan port LOKAL; wire DEFERRED total)

### Kontrak port mesin pengenal suara (LOKAL)

| Kolom | Isi |
|---|---|
| Nama bentuk | voice recognition engine port (local) |
| Kunci konten publik | (bukan kunci konten) — kelas `VoiceRecognitionService`, antarmuka `SpeechRecognitionEnginePort`, tipe `VoiceRecognitionInput` / `VoiceRecognitionResult` di `src/services/voice-recognition.ts` |
| Bentuk proto | Tidak ada bentuk wire apa pun (tidak tercatat). Masukan lokal: byte audio buram + sample rate + bahasa opsional; hasil lokal: teks + confidence opsional |
| Aturan generate | Audio wajib Uint8Array tidak kosong, ≤ 16 MiB (batas LOKAL `MAX_VOICE_AUDIO_BYTES`); sampleRate wajib integer 8.000–48.000 (rentang sanitasi lokal); bahasa, bila ada, wajib string 2–8 karakter alfanumerik/`-`. Tanpa mesin suntikan, `recognize` melempar `voice-recognition/engine-not-configured`. Keluaran mesin divalidasi bentuknya: teks wajib string; confidence, bila ada, disanitasi ke rentang 0..1; keluaran rusak = `voice-recognition/invalid-engine-result`; mesin melempar = `voice-recognition/engine-failed` (KernelError mesin diteruskan apa adanya) |
| Syarat relay | Tidak berlaku — tidak ada pengiriman stanza |
| Peringatan render | Permukaan ini memungkinkan mesin pengenal apa pun dipasang pemanggil; ia tidak mengklaim fitur transkripsi server apa pun. Kemungkinan tumpang tindih dengan D-1481-F tidak dapat diputuskan dari fakta recon-1487 |
| Status vektor | Terverifikasi oleh uji port/validasi di `test/phase2-voip.test.mjs` (tanpa vektor byte) |

---

## D-1488-C — Username surface

### Query username USync (protokol contact tercatat, HB-795 addendum 94)

| Kolom | Isi |
|---|---|
| Nama bentuk | usync username query (contact protocol) |
| Kunci konten publik | (bukan kunci konten) — fungsi `buildUsernameQueryNode`, kelas `UsernameService` di `src/services/username.ts` |
| Bentuk proto | Pola USync tercatat contacts.ts: `<iq to="s.whatsapp.net" type="get" xmlns="usync">` → `<usync context="interactive" mode="query" sid last="true" index="0">` → `<query><contact type="lid"/></query>` + `<list><user jid="…"/>…</list>` (elemen protokol contact tercatat HB-795 addendum 94, menggantikan penurunan pola `<username/>`). Atribut `id` iq diisi facade sesi seperti pola pohon |
| Aturan generate | jid wajib string tidak kosong; maks 256 pengguna per query (batas tercatat pola USync pohon), daftar lebih besar di-batch seperti `onWhatsApp`; sid dari generator suntikan (bawaan acak 8 byte hex, sama seperti pola contacts.ts) |
| Syarat relay | Pengiriman lewat `SessionPort.query` pohon (node yang dibangun builder dikirim apa adanya); jawaban wajib iq sah (`requireIqResult`) dan membawa `<usync><list>` — selain itu `service/invalid-response` |
| Peringatan render | Parse jawaban: per `<user>` di `<list>`, username + pin dibaca dari atribut anak `<contact username=… pin=…>`; bentuk teks `<username>` lama tetap fallback; pin tak berbentuk 4 digit dibuang; pengguna tanpa nama menghasilkan `username: null` (tidak dikarang) |
| Aturan pengalamatan | Per jid pengguna di `<list>` |
| Status vektor | Terverifikasi — vektor `usync-username-query`; tes `fix330-fix1458-username-mex-ids-contact-protocol` |

Vektor (sid tetap '0123456789abcdef', satu pengguna tetap
628111@s.whatsapp.net; hex = encodeNode codec pohon atas node iq
sebelum facade mengisi atribut `id`):

```json
{
  "name": "usync-username-query",
  "shape": "usync username query (contact protocol)",
  "bytes": "00f8081911fa000304291679f801f80c797de56a6dfc03736964fc1030313233343536373839616263646566619b8f2df802f8026df801f803250476f80271f801f8030e0cfaff0362811103",
  "notes": "Membuktikan node query yang dibangun buildUsernameQueryNode untuk masukan ini identik byte-demi-byte dengan pola USync tercatat pohon, elemen protokol <contact type=\"lid\"/>."
}
```

### Operasi Mex username (id tercatat, semantik bertipe DEFERRED)

| Kolom | Isi |
|---|---|
| Nama bentuk | username mex operations |
| Kunci konten publik | (bukan kunci konten) — `USERNAME_MEX_QUERY_IDS`, method `queryUsernameMex` pada `UsernameService` |
| Bentuk proto | Query id tercatat (tangkapan terakhir HB-795 addendum 94): check `26122779627399568`, set `25757341163897635`, get `25347099718279209`, pinSet `9749436995157074`, checkMulti `27134626522840290`, getRecommendations `26077456248616956`. Id berotasi antar-tangkapan — set tercatat sebelumnya: check `26124072630599520`, set `27108705368767936`, get `32618050064506056`, pinSet `25529696019976770` (checkMulti/getRecommendations sama). Data path hanya tercatat sebagai keluarga `xwa2_username_*`; bentuk variabel + field respons per operasi TIDAK tercatat |
| Aturan generate | `queryUsernameMex` mengirim id tercatat dengan variabel pemanggil apa adanya dan mengembalikan payload tunggal di bawah awalan `xwa2_username_`; nol/beberapa payload keluarga, error GraphQL, atau body tak terbaca = penolakan terstruktur (fail-closed), tidak ada semantik yang ditebak |
| Status vektor | Terverifikasi oleh `fix330-fix1458-username-mex-ids-contact-protocol` |

### Validasi format nama pengguna (aturan tercatat sebagai penjaga LOKAL)

| Kolom | Isi |
|---|---|
| Nama bentuk | username format validation (recorded rules, local guard) |
| Kunci konten publik | (bukan kunci konten) — fungsi `validateUsernameFormat` / `validateUsernamePin`, konstanta `USERNAME_MIN_LENGTH` / `USERNAME_MAX_LENGTH` di `src/services/username.ts` |
| Bentuk proto | Tidak ada |
| Aturan generate | Aturan tercatat donor (HB-795 addendum 94): sesudah trim panjang 4–30; diawali huruf; sesudahnya hanya `[a-zA-Z0-9._]` (tanpa tanda hubung); pin tepat 4 digit. Pelanggaran = `username/invalid-format` dengan konteks alasan. Ketersediaan + perlakuan huruf besar/kecil adalah vonis server lewat operasi Mex tercatat |
| Status vektor | Terverifikasi oleh uji validasi di `test/phase2-voip.test.mjs` + `fix330-fix1458-username-mex-ids-contact-protocol` |

### Menetapkan username (DEFERRED — bentuk variabel tak tercatat)

| Kolom | Isi |
|---|---|
| Nama bentuk | username set/claim (deferred) |
| Kunci konten publik | (bukan kunci konten) — method `setUsername` pada `UsernameService` melempar `username/deferred-wire-shape` |
| Bentuk proto | Query id set tercatat (`25757341163897635`) tetapi bentuk variabel + responsnya tidak — tidak ada klaim yang dikarang; `queryUsernameMex` menyediakan transport tercatat bagi pemanggil yang memegang bentuknya |
| Status vektor | Terverifikasi oleh uji deferred di `test/phase2-voip.test.mjs` + `fix330-fix1458-username-mex-ids-contact-protocol` |

<!-- end fragment p2-voip -->

<!-- fragment fixr2-ditems: adopsi D-1501-A / D-1504-A / D-1505-A / D-1506-A / D-1506-B + cek ulang D-1475-A -->

## Batch Fix R2 — adopsi delta D-1501/D-1504/D-1505/D-1506 (sumber: ledger run-1501/1504/1505/1506 + recon-1501/1504/1505/1506)

Aturan umum batch ini: hanya fakta yang TERCATAT yang diimplementasikan.
Nama field dan penempatannya tercatat untuk beberapa faset, tetapi NOMOR
field proto-nya tidak tercatat di ledger, recon, maupun katalog — untuk
faset itu permukaan lokal diimplementasikan penuh (validasi + bentuk
objek) dan enkode byte-nya dinyatakan **PARTIAL / wire-unrecorded**:
pembangun proto MENOLAK faset tersebut dengan error terstruktur bernama,
bukan membuangnya diam-diam (kelas cacat buang-diam-diam dilarang pohon
ini). Begitu nomor field tercatat, penolakan itu diganti enkode.

### D-1501-A — Terusan kanal (`sendForwardChannel`) — permukaan lokal, enkode PARTIAL

| Kolom | Isi |
|---|---|
| Nama bentuk | forwarded newsletter context (local) |
| Kunci konten publik | (bukan kunci konten) — `buildForwardChannelContent`, `NewsletterService.sendForwardChannel`, tipe `ForwardedNewsletterInfo` di `src/services/newsletter.ts` + slot `forwardedNewsletter` pada input kontekstual di `src/services/message-proto.ts` |
| Bentuk proto | Tercatat (ledger run-1501): info terusan kanal menempel pada `contextInfo` pesan terkirim sebagai sub-pesan berisi `newsletterJid`, `newsletterName`, `serverMessageId` (bawaan 1), `contentType`, `accessibilityText`, `forwardingScore` (bawaan 1), digabung ke contextInfo konten oleh pemanggil. NOMOR field contextInfo untuk sub-pesan ini dan nomor sub-field-nya TIDAK tercatat di mana pun (ledger/recon/katalog) — enkode byte = **PARTIAL / wire-unrecorded**; `buildMessageProto` atas konten yang membawa slot ini menolak `content/forwarded-newsletter-wire-unrecorded` |
| Aturan generate | info wajib objek; `newsletterJid` wajib string tidak kosong terklasifikasi newsletter; `newsletterName` wajib string tidak kosong; `serverMessageId`/`forwardingScore` disanitasi integer (bawaan 1); `contentType`/`accessibilityText` string opsional. Konten wajib berbentuk kontekstual (punya objek isi) — bentuk tanpa slot konteks ditolak `service/invalid-request`. `sendForwardChannel` mendelegasikan pengiriman ke port pengirim suntikan pemanggil (kontrak pohon sendiri, pola vote-poll); tanpa port ditolak `service/send-forward-no-transport`; kegagalan port dibungkus `service/send-forward-failed` |
| Aturan pengalamatan | JID tujuan wajib terklasifikasi newsletter |
| Status vektor | Terverifikasi (lokal) — vektor `forward-channel-merge` (objek konten hasil gabungan, tanpa byte) |

Vektor (konten teks diperluas tetap + info tetap; hasil = objek konten
dengan slot `forwardedNewsletter` ternormalisasi pada isi kontekstual):

```json
{
  "name": "forward-channel-merge",
  "shape": "forwarded newsletter context (local)",
  "input": { "extendedText": { "text": "halo" }, "info": { "newsletterJid": "120363000@newsletter", "newsletterName": "Kanal Uji" } },
  "merged": { "extendedText": { "text": "halo", "forwardedNewsletter": { "newsletterJid": "120363000@newsletter", "newsletterName": "Kanal Uji", "serverMessageId": 1, "forwardingScore": 1 } } },
  "notes": "Bawaan serverMessageId=1 dan forwardingScore=1 sesuai fakta tercatat run-1501; enkode byte sub-pesan TIDAK diklaim (nomor field tidak tercatat)."
}
```

### D-1504-A — Resolusi undangan kanal (`newsletterJidFromInvite`)

| Kolom | Isi |
|---|---|
| Nama bentuk | newsletter invite resolve (Mex) |
| Kunci konten publik | (bukan kunci konten) — `NewsletterService.newsletterJidFromInvite`, `extractNewsletterInviteCode` di `src/services/newsletter.ts` |
| Bentuk proto | Tercatat (ledger run-1504): tautan kanal `whatsapp.com/channel/<kode>` diresolusi ke JID newsletter lewat Mex dengan data path `xwa2_newsletter_metadata` dan input kunci bertipe `INVITE`. Query id yang dipakai adalah query id metadata newsletter yang sudah tercatat di pohon (`6563316087068696`) — query id khusus-undangan TIDAK tercatat terpisah; penyimpangan ini dicatat di sini dengan sadar. Jawaban dinormalisasi parser metadata yang sama (`parseNewsletterMetadata`), JID = field `id` hasil |
| Aturan generate | masukan boleh tautan penuh atau kode telanjang; kode = segmen sesudah `/` terakhir, wajib cocok `[A-Za-z0-9_-]+` tidak kosong — selain itu `service/invalid-request`. Variabel Mex persis `{ "input": { "key": "<kode>", "type": "INVITE" } }` |
| Status vektor | Terverifikasi — vektor `newsletter-invite-resolve` (variabel JSON + JID hasil untuk jawaban tetap) |

```json
{
  "name": "newsletter-invite-resolve",
  "shape": "newsletter invite resolve (Mex)",
  "variables": { "input": { "key": "AbC123xYz", "type": "INVITE" } },
  "resolvedJid": "120363000@newsletter",
  "notes": "Kode diekstrak dari tautan whatsapp.com/channel/AbC123xYz; jawaban Mex tetap membawa id 120363000@newsletter."
}
```

### D-1505-A — Event terima view-once tak tersedia + `viewOnceResend` opt-in

| Kolom | Isi |
|---|---|
| Nama bentuk | view-once unavailable notice (receive) |
| Kunci konten publik | (bukan kunci konten) — event `messages.view-once-unavailable` pada `MessagesEventMap` + opsi `viewOnceResend` pada `MessagesServiceOptions` di `src/services/messages.ts` |
| Bentuk proto | Tercatat (ledger run-1505): perangkat tertaut menerima stanza `<notification type="view_once_unavailable_fanout">`; permukaan lokal meng-emit event berisi kunci pesan (chat/id/participant dari atribut stanza, terjaga bentuk), `timestamp` (atribut `t` tersanitasi, bila ada), dan `pushName` (bila atribut itu ada). Bentuk anak stanza pemberitahuan TIDAK tercatat — tidak ada anak yang dikarang; hanya atribut yang benar-benar hadir yang dilaporkan |
| Aturan resend | `viewOnceResend` OPT-IN, bawaan MATI: mati = tidak ada stanza apa pun. Hidup = satu `<receipt type="retry">` ke chat asal dengan id pesan itu (bentuk receipt retry yang SUDAH tercatat di pohon untuk meminta kirim-ulang; bentuk khusus view-once tidak tercatat — penurunan ini dicatat dengan sadar). Kegagalan kirim dilaporkan pada event `messages.receipt-failed` yang sudah ada |
| Status vektor | Terverifikasi — vektor `view-once-unavailable-notice` (stanza tetap → payload event tetap) |

```json
{
  "name": "view-once-unavailable-notice",
  "shape": "view-once unavailable notice (receive)",
  "stanza": { "tag": "notification", "attrs": { "type": "view_once_unavailable_fanout", "from": "628111@s.whatsapp.net", "id": "MSG1", "t": "1730000000" } },
  "event": { "key": { "chatId": "628111@s.whatsapp.net", "id": "MSG1" }, "timestamp": 1730000000 },
  "notes": "Dengan viewOnceResend mati tidak ada stanza balasan; hidup, satu receipt type=retry ke from dengan id yang sama."
}
```

### D-1506-A — Spoiler media lewat `contextInfo.isSpoiler` — permukaan lokal, enkode PARTIAL

| Kolom | Isi |
|---|---|
| Nama bentuk | media spoiler flag (local) |
| Kunci konten publik | (bukan kunci konten) — flag `spoiler` pada `MediaInput` (`src/services/message-proto.ts`), helper `withMediaSpoiler` / `mediaSpoilerOf` (`src/services/content.ts`), laporan `spoiler` pada hasil `inspectMediaDownload` (`src/services/media-inspect.ts`) |
| Bentuk proto | Tercatat (ledger run-1506, dari fakta protokol saja — donor TRAP, tidak ada kode/strukturnya yang di-port): untuk media (image/video/audio/document/sticker/ptv) flag disetel sebagai `contextInfo.isSpoiler` pada pesan medianya, BUKAN dibungkus pesan spoiler field 118; teks non-media tetap jalur pembungkus. NOMOR field contextInfo untuk `isSpoiler` TIDAK tercatat di mana pun — enkode byte = **PARTIAL / wire-unrecorded**; `buildMessageProto` atas media ber-flag menolak `content/spoiler-wire-unrecorded`. Sisi terima/objek penuh: record mentah yang membawa `contextInfo.isSpoiler === true` (pada node media atau pembungkusnya) dilaporkan `spoiler: true` oleh inspeksi media |
| Aturan generate | `spoiler` bila hadir wajib boolean — selain itu penolakan terstruktur di batas konteks. `withMediaSpoiler` hanya menerima bentuk media (image/video/audio/document/sticker) — bentuk lain ditolak `content/not-media` |
| Status vektor | Terverifikasi (lokal) — vektor `media-spoiler-flag` |

```json
{
  "name": "media-spoiler-flag",
  "shape": "media spoiler flag (local)",
  "rawRecord": { "imageMessage": { "mediaKey": "<32 byte>", "directPath": "/x", "contextInfo": { "isSpoiler": true } } },
  "inspectionSpoiler": true,
  "notes": "Klasifikasi objek saja; byte contextInfo tidak diklaim (nomor field tidak tercatat)."
}
```

### D-1506-B — Klasifikasi media `instantImageMessage` / `instantVideoMessage`

| Kolom | Isi |
|---|---|
| Nama bentuk | instant media classification |
| Kunci konten publik | (bukan kunci konten) — fungsi `getMediaType` + pengenalan kunci instant pada `inspectMediaDownload` di `src/services/media-inspect.ts` |
| Bentuk proto | Tercatat (ledger run-1506 + run-0521/run-1328): kunci pesan `instantImageMessage` dan `instantVideoMessage` adalah kelas pesan media tercatat (field Message 135 untuk instant image tercatat; nomor field instant video tidak tercatat konsisten — klasifikasi di sini bekerja pada KUNCI OBJEK, bukan nomor field, jadi tidak ada nomor yang dikarang). Aturan klasifikasi tercatat: `instantImageMessage` → `image`; `instantVideoMessage` → `gif` bila `gifPlayback` benar, selain itu `video` |
| Aturan generate | Klasifikasi murni, terjaga bentuk, tanpa I/O: record bukan objek / kunci bukan objek → tidak terklasifikasi (`undefined` dari `getMediaType`; inspeksi melanjutkan seperti sebelumnya) |
| Status vektor | Terverifikasi — vektor `instant-media-classify` |

```json
{
  "name": "instant-media-classify",
  "shape": "instant media classification",
  "cases": [
    { "record": { "instantImageMessage": {} }, "mediaType": "image" },
    { "record": { "instantVideoMessage": {} }, "mediaType": "video" },
    { "record": { "instantVideoMessage": { "gifPlayback": true } }, "mediaType": "gif" }
  ],
  "notes": "Sesuai aturan tercatat run-1506: gif hanya bila gifPlayback benar."
}
```

### D-1475-A — cek ulang nomor field add-on edit terenkripsi (tetap PARTIAL)

Pencarian ulang batch ini (pohon `src/` + `spec/`, ledger penuh, recon
run-1475, laporan Fix-All pasca-3.0.1): TIDAK ada nomor field proto untuk
add-on pesan terenkripsi-rahasia yang tercatat di sumber mana pun — hanya
nama bentuk objeknya. Putusan: tetap **PARTIAL**; hook terima di
`MessagesService.processEncryptedEdit` dan catatan utang eksplisitnya
TIDAK diubah (kata-katanya sudah tepat: parser tidak mencatat field untuk
add-on itu, mengarang nomor wire dilarang). Faset ini menutup hanya bila
sebuah sumber tercatat di masa depan memberi nomor field-nya.

<!-- fragment fix303ext: F1 envelope terima + D-0671-D1 permukaan newsletter -->

## Batch FIX303-EXT — envelope F1 (jalur terima/klasifikasi) + D-0671-D1

### F1 — Envelope `lottieStickerMessage` / `audioStickerMessage` / `groupMentionedMessage` / `spoilerMessage`

| Kolom | Isi |
|---|---|
| Nama bentuk | sticker / mention / spoiler envelope (receive) |
| Kunci konten publik | (bukan kunci konten baru) — kunci envelope pada record pesan ter-decode; klasifikasi di `inspectMediaDownload` / `getMediaType` (`src/services/media-inspect.ts`) dan unwrap record `unwrapMessageRecord` + konstanta `MESSAGE_ENVELOPE_KEYS` (`src/services/message-proto.ts`) |
| Bentuk proto | Keempatnya adalah pesan pembungkus (future-proof) yang membawa pesan dalam pada slot `message`-nya — pola yang sama dengan pembungkus yang sudah ditangani pohon (`viewOnceMessage`, `ephemeralMessage`, `documentWithCaptionMessage`, …). `lottieStickerMessage` membungkus pesan stiker; `audioStickerMessage` membungkus bentuk stiker-bersuara; `groupMentionedMessage` membungkus pesan yang konteksnya membawa sebutan grup; `spoilerMessage` membungkus pesan yang isinya ditandai spoiler. NOMOR field byte keempatnya TIDAK tercatat di sumber pohon mana pun — karena itu perlakuan di sini adalah tingkat record/klasifikasi saja (PARTIAL untuk enkode/dekode byte; tidak ada nomor yang dikarang, mengikuti preseden D-1506-A) |
| Aturan generate | Tidak ada jalur generate pada batch ini; keempatnya adalah bentuk terima. Klasifikasi murni, terjaga bentuk, tanpa I/O: record bukan objek / nilai envelope bukan objek → tidak diturunkan; penurunan dibatasi 16 lapis + penjaga siklus (inspeksi) dan batas kedalaman konten (unwrap record) |
| Syarat relay | Relay atas record yang ter-unwrap mengikuti bentuk dalamnya persis seperti pembungkus lain yang sudah ditangani |
| Syarat kutipan dan sebutan | `groupMentionedMessage`: sebutan grup hidup pada contextInfo pesan dalam — unwrap tidak mengubahnya. `spoilerMessage`: kehadiran pembungkus menandai hasil inspeksi `spoiler: true` (sejajar flag konteks D-1506-A) |
| Peringatan render | Sebelum entri ini, pesan dalam keempat pembungkus terklasifikasi unknown / `missing-media` dan dibuang jalur terima — itulah cacat yang diperbaiki |
| Aturan pengalamatan | Mengikuti mode chat |
| Status vektor | Terverifikasi (lokal, tingkat record) — vektor `envelope-f1-unwrap` di bawah; vektor byte BELUM ADA (nomor field tidak tercatat) — status jujur: PARTIAL |

Vektor (record tetap → hasil unwrap/klasifikasi tetap):

```json
{
  "name": "envelope-f1-unwrap",
  "shape": "sticker / mention / spoiler envelope (receive)",
  "cases": [
    { "record": { "lottieStickerMessage": { "message": { "stickerMessage": { "mediaKey": "<32 byte>", "directPath": "/x" } } } }, "mediaType": "sticker", "wrappers": ["lottieStickerMessage"] },
    { "record": { "audioStickerMessage": { "message": { "stickerMessage": { "mediaKey": "<32 byte>", "directPath": "/x" } } } }, "mediaType": "sticker", "wrappers": ["audioStickerMessage"] },
    { "record": { "groupMentionedMessage": { "message": { "extendedTextMessage": { "text": "halo" } } } }, "envelopes": ["groupMentionedMessage"] },
    { "record": { "spoilerMessage": { "message": { "imageMessage": { "mediaKey": "<32 byte>", "directPath": "/x" } } } }, "mediaType": "image", "spoiler": true, "wrappers": ["spoilerMessage"] }
  ],
  "notes": "Klasifikasi tingkat record saja; byte proto tidak diklaim (nomor field keempat envelope tidak tercatat di pohon)."
}
```

### D-0671-D1 — Wawasan kanal (`fetchInsights`) + undangan admin tertunda (`fetchPendingInvites`)

| Kolom | Isi |
|---|---|
| Nama bentuk | newsletter insights / pending admin invites (Mex) |
| Kunci konten publik | (bukan kunci konten) — method `NewsletterService.fetchInsights` / `NewsletterService.fetchPendingInvites`, parser `parseNewsletterInsights` / `parseNewsletterPendingInvites`, tipe `NewsletterInsight` / `NewsletterPendingInvite` di `src/services/newsletter.ts` |
| Bentuk proto | Mex `w:mex` persis pola layanan yang ada. `fetchInsights`: variabel `{ newsletter_id, metric_ids }` — id metrik dikirim sebagai STRING (bentuk wire terkini tercatat, pengayaan F3): angka di-stringify di batas, bukan dikirim sebagai number. `fetchPendingInvites`: variabel `{ user_id, country, limit }` — membawa user id + parameter `country` + `limit` (limit disanitasi 1..100, bawaan 25). Data path undangan tertunda `xwa2_newsletter_admin` tercatat (ledger run-0671); data path wawasan mengikuti keluarga penamaan tercatat yang sama. Query id khusus kedua operasi TIDAK tercatat terpisah — dipakai query id metadata newsletter tercatat (`6563316087068696`), penyimpangan yang sama dan dicatat sadar seperti D-1504-A. Status keseluruhan: PARTIAL pada faset query id |
| Aturan generate | `fetchInsights`: JID wajib string tidak kosong; daftar metrik wajib tidak kosong; setiap metrik wajib number finite (di-trunc lalu di-stringify) atau string tidak kosong — selain itu `service/invalid-request`. `fetchPendingInvites`: user id dan country wajib string tidak kosong |
| Syarat relay | — |
| Peringatan render | Jawaban dinormalisasi defensif: payload bukan list (atau entri bukan objek / tanpa metrik/nilai numerik untuk wawasan) ditolak `service/invalid-response`, tidak pernah hasil kosong karangan. Koleksi dibatasi (wawasan 256, undangan 1024) |
| Aturan pengalamatan | JID kanal untuk wawasan; user id untuk undangan |
| Status vektor | Terverifikasi (lokal) — vektor `newsletter-insights-request` + `newsletter-pending-invites-request` (variabel JSON tetap → hasil parse tetap) di `test/fix303ext-features.test.mjs`; byte/stanza server tidak diklaim |

```json
{
  "name": "newsletter-insights-request",
  "shape": "newsletter insights (Mex)",
  "variables": { "newsletter_id": "120363000@newsletter", "metric_ids": ["7", "reach"] },
  "parsed": [{ "metric": "7", "value": 42 }],
  "notes": "Metrik angka 7 terkirim sebagai string \"7\" sesuai bentuk wire F3; jawaban tetap satu entri terparse."
}
```

```json
{
  "name": "newsletter-pending-invites-request",
  "shape": "newsletter pending admin invites (Mex)",
  "variables": { "user_id": "628111@s.whatsapp.net", "country": "ID", "limit": 25 },
  "parsed": [{ "jid": "120363000@newsletter", "userId": "628222@s.whatsapp.net", "state": "pending" }],
  "notes": "Permintaan membawa user id + country + limit persis; jawaban tetap satu entri terparse."
}
```

## Batch 3.0.5 — delta fitur farm (wave-2)

Entri spec-first untuk delta yang diadopsi pada batch 3.0.5.
Bentuk yang tidak punya fakta wire tercatat TIDAK ditulis di sini
sebagai klaim — delta itu tetap PROTO-WALL (lihat laporan batch).

### D-1698-B / D-1704-J — Tema chat langsung (`chatTheme`)

- Bentuk: pesan protokol (field pesan 12) tipe `CHAT_THEME_SETTING`
  (34), payload tema di field protokol 30. Layout payload mengikuti
  fakta proto tercatat: field 1 `settingTimestampMs` (int64),
  field 2 `clearTheme` (bool), field 3 `colorSchemeId` (string),
  oneof wallpaper: field 10 default (`isDoodleEnabled` bool 1),
  field 11 solidColor (fixed32 ARGB light 1 / dark 2, bool doodle 3,
  fixed32 doodle light 4 / dark 5), field 12 stockImage (string id 1,
  float dim 2), field 13 customImage (string directPath 1, bytes
  mediaKey 2 / fileEncSha256 3 / fileSha256 4, float dim 5),
  field 14 animated (string id 1, float dim 2).
- Generate dan relay memakai SATU builder (`buildMessageProto` /
  `parseMessageProto` di `src/services/message-proto.ts`) — paritas
  invarian D. `ChatsService.buildDirectChatThemeContent` membangun
  nilai kontennya; tiga metode tema legacy di ChatsService tetap
  'service/unsupported' (layanan itu tidak punya port relay).

```json
{
  "name": "chat-theme-solid-basic",
  "shape": "chatTheme",
  "bytes": "62241022f2011f0880d095ffbc311a08736368656d652d315a0c0d332211ff15665544ff1801",
  "notes": "Tema warna solid: timestamp 1700000000000, colorSchemeId 'scheme-1', ARGB light 0xFF112233 / dark 0xFF445566, doodle aktif."
}
```

```json
{
  "name": "chat-theme-clear-basic",
  "shape": "chatTheme",
  "bytes": "62071022f201021001",
  "notes": "Hapus tema: hanya clearTheme=true pada payload tipe 34."
}
```

```json
{
  "name": "chat-theme-stock-basic",
  "shape": "chatTheme",
  "bytes": "62151022f20110620e0a0773746f636b2d37150000003f",
  "notes": "Wallpaper stok: stockImageId 'stock-7', dimLevel 0.5 (float32)."
}
```

### HB-1052 — Label member grup (`memberLabel`)

- Bentuk: pesan protokol (field pesan 12) tipe
  `GROUP_MEMBER_LABEL_CHANGE` (30), payload label di field
  protokol 27: field 1 `label` (string, maks 256 karakter,
  tanpa karakter kontrol — label kosong menghapus label),
  field 2 `labelTimestamp` (int64), field 3 `showAdminBadge`
  (bool). Bentuk yang sama dibawa ContextInfo field 62 pada
  pesan grup biasa (label pengirim saat ini); parse
  meneruskannya ke konten ter-commit dan relay mengkodekannya
  kembali (paritas invarian D, satu builder
  `buildMessageProto` / `parseMessageProto`).
- Penerimaan: stanza tipe 30 ter-commit + ter-receipt lewat
  pipa terkunci biasa, lalu menerbitkan
  `group.member-tag.update` dengan participant = pengirim
  terotentikasi stanza. Tipe 30 tanpa payload label yang sah
  tetap `content/unknown-shape`.

```json
{
  "name": "member-label-basic",
  "shape": "memberLabel",
  "bytes": "6217101eda01120a085441474c4142454c10c086cfc9061801",
  "notes": "Label 'TAGLABEL', labelTimestamp 1765000000, showAdminBadge aktif."
}
```

```json
{
  "name": "member-label-clear-basic",
  "shape": "memberLabel",
  "bytes": "6207101eda01020a00",
  "notes": "Hapus label: label kosong pada payload tipe 30."
}
```

### HB-1035 addendum 14 — Berbagi kunci sinkronisasi app-state (`appStateSyncKeyShare`)

- Bentuk: pesan protokol (field pesan 12) tipe 7, payload di
  field protokol 7: `keys` (field 1, berulang, maks 16);
  tiap kunci membawa `keyId` (field 1: pesan pembungkus,
  byte key id di field 1-nya, 1–1024 byte) dan `keyData`
  (field 2: pesan pembungkus — byte material kunci di field
  1, 1–1024 byte di parse dan tepat 32 byte di batas
  kredensial; `fingerprint` field 2 maks 1024 byte;
  `timestamp` field 3 int64 detik epoch). Parse-only:
  telepon mendorong kunci mutasi app-state ke perangkat
  tertaut lewat pesan ini, jadi `buildMessageProto` menolak
  bentuk ini dengan `content/unknown-shape` seperti
  notifikasi history-sync. Berbagi tanpa entri kunci yang
  dapat dipakai juga `content/unknown-shape`, tidak pernah
  dibuang diam-diam.
- Penerimaan: kunci diteruskan ke penyimpanan kunci
  app-state inti (kredensial `appStateSyncKeys`, bertahan
  restart) sebelum commit penanda; kegagalan penyimpanan
  meninggalkan pesan tak-tercommit agar redelivery
  menawarkan kunci lagi. Commit memicu resync app-state
  inti (iq `w:sync:app:state`).

```json
{
  "name": "appstate-key-share-basic",
  "shape": "appStateSyncKeyShare",
  "bytes": "624210073a3e0a3c0a100a0e61707073746174652d6b65792d3112280a202a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a18c086cfc906",
  "notes": "Satu kunci: keyId 'appstate-key-1', keyData 32 byte 0x2a, timestamp 1765000000. Vektor parse-only (tanpa encoder)."
}
```

### HB-1035 addendum 26 — Permintaan kunci sinkronisasi app-state (`appStateSyncKeyRequest`)

- Bentuk: pesan protokol (field pesan 12) tipe 7, payload di
  field protokol 8: `keyIds` (field 1, berulang, 1–16);
  tiap entri adalah pesan `AppStateSyncKeyId` (byte key id
  di field 1, 1–1024 byte). Perangkat tertaut yang tidak
  memegang kunci yang dinamai state syncd server meminta
  kunci itu ke perangkat utama; utama menjawab dengan
  `appStateSyncKeyShare`. Dispatch parse berbasis field:
  field 8 → request; field 7 → share (tipe 6 maupun 7).
- Pengiriman: resync inti yang fetch-nya melaporkan
  `missingKeyIds` meneruskan id itu sekali per sesi ke
  layanan pesan, yang mengirim request ke JID utama akun
  sendiri lewat jalur kirim biasa.

```json
{
  "name": "appstate-key-request-basic",
  "shape": "appStateSyncKeyRequest",
  "bytes": "6216100742120a100a0e61707073746174652d6b65792d31",
  "notes": "Satu keyId 'appstate-key-1': protokol tipe 7, field 8 membawa request."
}
```

### D-1710-B / D-1767-D (+ addendum 1) — Kosakata tombol native-flow

- Bukan bentuk konten baru: nama tombol pada bentuk interaktif yang
  sudah terkatalog (`interactive-card-biz-basic`). Registry nama
  tercatat di `src/services/native-flow.ts`: basis 5 nama +
  D-1710-B 11 nama (`flow`, `cta_reminder`, `cta_cancel_reminder`,
  `send_location`, `address_message`, `catalog_message`,
  `review_order`, `order_details`, `payment_status`,
  `transaction_details`, `cta_open_webview`) + D-1767-D 2 nama baru
  (`cta_call`, `payment_info`; 11 nama donor lainnya tumpang tindih)
  + addendum 1 17 nama (`booking_confirmation`, `order_status`,
  `payment_method`, `payment_reminder`, `message_with_link`,
  `message_with_link_status`, `cta_catalog`, `galaxy_message`,
  `cta_app`, `call_permission_request`, `payment_request`,
  `api_signup`, `inapp_signup`, `form_message`, `menu_options`,
  `a2ui_reply_action`, `mpm`).
- Fakta pendukung tercatat: set flow yang dirender web (15 nama,
  `WEB_SUPPORTED_INTERACTIVE_FLOWS`), pemetaan nama→flow
  (`review_and_pay`→`order_details`, `review_order`→`order_status`,
  `open_webview`→`message_with_link`), batas tombol (quick_reply
  maks 10, nama lain maks 3), dan aturan quick_reply tidak dicampur
  jenis lain — semuanya ditegakkan `checkNativeFlowButtons`.

```json
{
  "name": "interactive-cta-call-basic",
  "shape": "interactive",
  "bytes": "ea024a120e0a0c487562756e6769206b616d6932380a340a086374615f63616c6c12287b22646973706c61795f74657874223a2254656c65706f6e222c226964223a2263616c6c2d31227d1801",
  "notes": "Kartu interaktif dengan tombol nama D-1767-D 'cta_call' — membuktikan nama kosakata baru lolos encoder bentuk interaktif yang sama (paritas generate/relay invarian D)."
}
```

### D-1767-A — Node `<biz>` diperkaya

- Node pendamping `<biz>` pada stanza interaktif kini selalu membawa
  child `quality_control` (`decision_id` hex 20 byte acak,
  `decision_source` 'df'); flow bernama (mpm, cta_catalog,
  send_location, call_permission_request,
  wa_payment_transaction_details,
  automated_greeting_message_view_catalog) membawa child
  `interactive` v2 + `native_flow_name`; interaktif generik v9
  'mixed'; list membawa child `list` v2 'product_list';
  review_and_pay / payment_info mencap `native_flow_name` pada node
  biz (`order_details` / `payment_info`). Builder tunggal:
  `buildBizCompanionNode` di `src/services/messages.ts`.

### D-1767-B — Poll kuis: penanda wire + gerbang newsletter

- Fakta stanza tercatat: poll kuis ke newsletter membawa
  `<meta polltype="quiz_creation">` (poll biasa: `creation`) +
  contenttype `text`; kuis di luar newsletter ditolak.
  `buildQuizPollSendPlan` di `src/services/quiz-poll.ts`
  menegakkannya ('runtime/quiz-newsletter-only'). Tiga fakta
  deskriptor (correctAnswer/hideVoter/canAddOption) tetap lokal —
  tidak ada nomor field proto tercatat untuk mereka.

### D-1698-C — Newsletter: daftar langganan + aksi batch

- Query Mex tercatat: id `6388546374527196`, path
  `xwa2_newsletter_subscribed` (`NewsletterService.fetchSubscribedNewsletters`,
  jawaban dinormalisasi parser metadata yang sama).
- Aksi batch tercatat: follow/unfollow/mute/unmute/delete atas
  maks 100 channel, sekuensial, jeda default 550 ms
  (`newsletterBatchAction`); kegagalan per channel dilaporkan per
  hasil, tidak membatalkan batch.

### HB-888 addendum 4 — Binding subscribers basi, hitungan lewat metadata

- Fakta bundle tercatat (donor, stream-read run-2971): query id
  `9783111038412085` pada bundle Web kini adalah query
  pending-admin-invites, dan path `xwa2_newsletter_subscribers`
  tidak ada pada responsnya. Binding lama `getSubscribers`
  (id + path itu) selalu berakhir `service/invalid-response`.
- Query followers tercatat: id `27472091235714801`
  (donor `Mex.js`: SUBSCRIBERS = FOLLOWERS); query
  pending-admin-invites donor `28049623068067370`. Bentuk
  hitungan pada respons followers TIDAK tercatat — hitungan
  tidak ditebak dari respons itu.
- Alokasi v3: `getSubscribers` membaca hitungan dari query
  metadata tercatat (`6563316087068696`, path
  `xwa2_newsletter`, `thread_metadata.subscribers_count`
  yang sudah dijudge parser metadata). Hitungan absen →
  `service/invalid-response`, tidak pernah 0 fabrikasi
  (disiplin HB-888 induk tetap).

### HB-795 addendum 88 — Newsletter: daftar pengirim reaksi (Mex)

- Query Mex tercatat: id `29575462448733991`, path
  `xwa2_newsletters_reaction_sender_list`, input
  `{ input: { id: <channel JID>, server_id: <server id pos> } }`
  (`NewsletterService.newsletterReactionSenders`) — pasangan
  reaksi dari daftar pemilih poll.
- Penamaan entri respons TIDAK tercatat; parser
  (`parseNewsletterReactionSenders`) fail-closed: hanya array
  JID string atau objek berkunci daftar pengirim dengan entri
  string / record ber-`jid`/`id` string yang diterima, dedupe
  kemunculan pertama, cap 1024; bentuk lain →
  `service/invalid-response`, tidak pernah ditebak.
- Tes: `fix330-fix1421-newsletter-reaction-senders-mex`.

### HB-795 addendum 95 — Message capping: fetch info kuota chat baru (Mex)

- Query Mex tercatat: id `27910975521856601`, path
  `xwa2_message_capping_info`, input
  `{ type: 'INDIVIDUAL_NEW_CHAT_THREAD' }`
  (`MessageCappingService.fetchNewChatMessageCap`).
- Payload tercatat: `total_quota` / `used_quota` /
  `capping_status` (`NONE` | `CAPPED` | `FIRST_WARNING` |
  `SECOND_WARNING`) + timestamp siklus. Derivasi:
  `capped` = status CAPPED; `warned` = FIRST/SECOND_WARNING;
  `unlimited` = tanpa total_quota; `remaining` =
  max(total-used, 0) hanya dari dua kuota tercatat. Nama
  field timestamp siklus tidak tercatat — dibaca hanya di
  bawah `cycle_timestamp`/`timestamp`, nilai tak terbaca
  dibuang, bukan ditebak. Kuota/status tercatat-tapi-rusak
  → `service/invalid-response`.
- Hasil fetch emit `message-capping.update` (event yang
  sama dengan push notifikasi).
- Tes: `fix330-fix1459-message-capping-info-query`.

### HB-795 addendum 91 — Retensi message-secret (capture, expiry, forget, candidate lookup)

- Setiap pesan bercap yang ter-commit (kirim, terima,
  history-sync — semuanya lewat seam commit yang sama)
  menahan secret-nya di store sinyal
  (`rememberMessageSecret` atas slot `saveMessageSecret`
  HB-795 addendum 93), best-effort: kegagalan retensi
  tidak pernah menggagalkan commit.
- Expiry: secret permukaan status (chat
  `status@broadcast` / group-status) hidup 24 jam dari
  timestamp pesan; secret pesan disappearing mengikuti
  expiration pesannya bila record menyatakannya — record
  lapisan ini hanya membawa vonis wrapper, jadi tidak ada
  expiry yang dikarang untuknya. Store menegakkan expiry:
  load sesudah expiry menjawab kosong dan membuang record.
- Revoke terikat melupakan secret target
  (`forgetMessageSecret`, semua bentuk alamat chat-nya).
- Lookup add-on edit berjalan atas bentuk alamat kandidat
  (ejaan LID/PN chat + chat kunci target) dan kedua
  perspektif pengirim, lalu menyelesaikan secret dari
  store retensi bila record tidak membawanya; ikatan
  penulis tetap yang memutuskan.
- Tes: `fix330-fix1437-message-secret-retention`.

### HB-795 addendum 90 — Group history: seleksi pengirim + otorisasi retry (permukaan lokal)

- Fakta tercatat donor: seleksi maks 100 pesan / 30 hari,
  hanya tipe shareable, lewati pesan error + disappearing
  kedaluwarsa, dedupe `id:participant:fromMe`; maks 1 pin
  non-media di luar jendela; daftar add-option poll;
  kompresi zlib RFC 1950; group-status + view-once tidak
  pernah ikut. Bundle retry hanya untuk penerima bundle
  atau perangkat sendiri (id PN/LID sendiri + alternatif
  terhubungnya), ditolak sebelum kerja sesi apa pun.
- Alokasi lokal (`src/services/group-history.ts`):
  `selectGroupHistoryMessages`,
  `selectOutOfWindowPinnedMessages`,
  `buildPollAddOptionLists`, `compressGroupHistory` /
  `decompressGroupHistory`, `authorizeGroupHistoryRetry`
  (predikat murni atas bentuk alamat terlipat + alternatif
  LID/PN pemanggil).
- Wire bundle = **DEFERRED**: nomor field proto bundle,
  bentuk stanza reporting node, dan derivasi reporting
  token TIDAK tercatat — `buildGroupHistoryBundle`
  menolak `group-history/deferred-wire-shape` menyebut
  ketiganya, tidak ada byte bundle yang dikarang.
- Tes: `fix330-fix1436-group-history-sender-retry-auth`.

### HB-1088 — Permukaan newsletter/proto donor belum dialokasikan

Inventaris hutang pencatatan (sumber donor run-2971; status
bukti sebagian besar Derived/Offline, hanya AdminCapabilities
+ transport status diklaim Live oleh donor dan TIDAK
terverifikasi live di pohon ini). Wire behaviour tidak
difabrikasi dari klaim Derived (invarian D): setiap
permukaan di bawah berstatus DEFERRED sampai fakta wire-nya
terekam dari bundle/live, dan permukaan kode
(`src/services/newsletter-surfaces.ts`) menjawab vonis
terstruktur `service/not-allocated` untuk semuanya.

| Permukaan | Fakta tercatat | Status bukti | Pencatatan yang masih terutang |
|---|---|---|---|
| `status-revoke-wire` | revoke status newsletter `edit=8`, reaksi `edit=7`, ack `<ack class="status">`, media `meta interaction_type=question`; bentuk POSTING `<status>`+`<plaintext>` sudah tercatat (D-1704-C add. 1), bentuk revoke belum | Derived (transport status diklaim Live donor) | bentuk stanza revoke + ack dari bundle/live |
| `questions-and-polls` | questions `<meta questiontype=question\|response\|reply>`, poll result `<meta polltype=result_snapshot>`, photo polls (`pollContentType: IMAGE` + `pollCreationOptionImageMessage`), vote poll channel sha256 mentah; v3 hanya `quiz_creation` | Derived/Offline | bentuk meta + proto photo-poll + bentuk vote dari bundle/live |
| `admin-queries` | AdminCapabilities, AdminInfo, Followers (`27472091235714801`), PendingAdminInvites, Pin/UnpinMessages, PollVoters, ReactionSenders, LabelAiContent/LabelPaidPartnership, mutasi admin-invite, QuestionResponseState, Recommended/Similar, DirectoryList/Search/Categories; v3 hanya fetchInsights | Derived (AdminCapabilities diklaim Live donor) | id query + variabel + bentuk respons per query dari bundle/live |
| `server-link-preview` | `fetchServerLinkPreview` (`xwa2_newsletter_link_preview`), About MEX emoji+ephemeral, fetchAbout `xwa2_users_updates_since` | Derived/Offline | id query + bentuk respons dari bundle/live |
| `notices-opt-out-push` | TOS `fetchUserNotices/updateUserNoticeStage`, opt-out `fetchOptOutList/updateOptOut`, push `fetchPushSettings` | Derived/Offline | id query + bentuk respons dari bundle/live |
| `proto-fields-128-131-kyber` | proto Message field 128–131 (splitPaymentUpdateMessage, musicMessage, statusLinkPreviewMetadata, botPlatformRegistrationSuccessMessage — urutan daftar donor; pemetaan per-field belum terekam), `kyberCiphertext/kyberPreKeyId` di PreKeySignalMessage, 21 operasi notifikasi `w:mex` belum termodel | Derived/Offline | pemetaan nomor field + bentuk sub-proto dari bundle/live |

### D-1703-A — Terima channel plaintext

- Stanza `<message>` dari channel dengan child `<plaintext>`
  (proto pesan polos, bukan ciphertext Signal) di-decode parser
  bersama, di-commit ke store dan diumumkan sebagai
  `messages.upsert`; stanza channel tanpa child itu tetap ditolak
  'messages/unsupported-chat' (HB-691). Tidak ada receipt ke channel
  (tidak ada bentuk receipt channel tercatat).

### D-1703-B — Path upload media newsletter

- Path tercatat terpisah dari `/mms/`: `/newsletter/newsletter-image`,
  `/newsletter/newsletter-video`, `/newsletter/newsletter-document`,
  `/newsletter/newsletter-audio` (+ flag query `server_thumb_gen=1`),
  dipilih opsi `newsletter: true` pada `MediaService.uploadMedia`;
  peta diekspor sebagai `NEWSLETTER_MEDIA_PATH`.

### D-1703-C — Cache metadata grup bawaan

- Permukaan lokal: `GroupsService` kini membawa cache LRU metadata
  grup terbatas (default 256, opsi `metadataCacheSize`, 0 = mati) +
  coalescing request sejenis yang bersamaan; metode mutasi milik
  layanan sendiri menginvalidasi entri; `dispose()` mengosongkan;
  invalidasi manual via `invalidateGroupMetadata`.

### D-1704-C addendum 1 — Publish status channel

- Bentuk wire tercatat: stanza TOP-LEVEL `<status to=<channel>
  id=<message id> type="text">` dengan satu child `<plaintext>`
  berisi byte proto pesan (`buildChannelStatusPublishNode` +
  `NewsletterStatusSender.publishChannelStatus`); sisi terima
  di-decode `parseChannelStatusNode` (bentuk CB:status yang sama).

### D-1704-C — Sisi terima terpasang (Batch D 3.0.6)

- Wiring terima yang sebelumnya hilang kini dibangun:
  `ChannelStatusReceiver` (`src/services/newsletter-status.ts`)
  berlangganan stanza top-level `<status>` pada port sesi; stanza
  yang ter-decode sebagai status channel di-emit sebagai event
  `newsletter.channel-status` (payload `{ status }` pada peta event
  milik receiver, `ChannelStatusEventMap`); stanza `<status>` yang
  BUKAN status channel dijawab ack `buildChannelStatusAckNode`
  (bentuk ack tercatat pohon: `<ack class="status" id to>` + echo
  type/participant/recipient) supaya tidak tertelan maupun
  terkirim-ulang selamanya. Sisi FETCH status tetap walled — tidak
  dibangun.

### D-1715-B — Enumerasi kunci resend PDO (Batch D 3.0.6)

- Klasifikasi proto-wall 3.0.5 untuk item ini KELIRU: tidak ada
  celah wire — yang tercatat adalah logika lokal murni, kini
  dibangun sebagai `buildPdoResendKeys` (`src/services/pdo-resend.ts`).
  Kandidat kunci: basis, varian participant-alt, varian remoteJid-alt,
  varian kedua alt (urutan stabil, duplikat runtuh). Arah `fromMe`
  dihitung dari participant terhadap identitas sendiri (PN + LID,
  sufiks device diabaikan); `fallbackParticipant` konteks quoted
  ikut dalam hitungan itu (delta tercatat D-1715-B); bila arah TIDAK
  pasti (pemanggil tidak memberi `fromMe`), enumerasi menambah
  kunci arah-berlawanan: kunci basis terbalik + varian remoteJid-alt
  terbalik dengan participant asal. Bentuk alt dapat dipasok
  pemanggil atau lewat callback resolver; resolver yang melempar
  terdegradasi ke "tanpa bentuk alt".

### D-1721-A — Repacketize Opus code-3 (Batch D 3.0.6)

- Util murni `repacketizeOggOpusToCode3` + parser minimal
  `parseOggOpusPackets` (`src/services/ogg-opus.ts`), dibangun dari
  algoritma tercatat di diff donor terfarm: paket code-0 (satu frame
  per paket) digrup ulang menjadi paket code-3 (bawaan 3 frame =
  3x20 ms) supaya voice note PTT terbaca di iOS. Grup hanya menyatukan
  frame berurutan berkonfigurasi sama (maks `framesPerPacket`,
  sah 1–48, di luar itu `media/invalid-frames-per-packet`); halaman
  OpusHead/OpusTags dipertahankan sebagai dua halaman pertama;
  granule halaman audio = preSkip + sampel kumulatif (durasi frame
  per konfigurasi TOC sesuai tabel tercatat); halaman terakhir
  bertanda EOS; CRC Ogg (polinomial 0x04c11db7) dihitung ulang per
  halaman. Input yang bukan stream OGG/Opus code-0 dikembalikan
  utuh byte-per-byte. Util ini SENGAJA belum dihubungkan ke jalur
  kirim media — ia permukaan lokal murni sesuai fakta tercatat.

### D-1722-A — Parse `bot_product` + `encryption_keys` (Batch D 3.0.6)

- Sisi PARSE dibangun di `parseGroupNode` (`src/services/groups.ts`)
  dari definisi tercatat di diff skema: atribut participant
  `bot_product` muncul sebagai `GroupParticipant.botProduct` HANYA
  untuk nilai tercatat (`GROUP_BOT_PRODUCTS`: 11 nilai `1p_*`/`3p_*`);
  nilai di luar set tercatat tidak dimunculkan. Node anak grup
  `<encryption_keys>` (pengganti node `light_e2ee` yang dihapus)
  muncul sebagai `GroupMetadata.encryptionKeys`: child wajib
  `group_encryption_key` + child opsional `membership_form_key`,
  masing-masing `{ keyId, keyUpdateTime, key }` dari atribut
  `key_id`/`key_update_time` + konten byte mentah; child tanpa
  konten byte tidak menghasilkan material kunci. Salinan metadata
  dari cache menyalin byte kunci (isolasi mutasi HB-794). Sisi
  encode/keluar tetap deferred — tidak ada bentuk keluar tercatat
  yang dibangun di sini.

### D-1704-K — `deviceIndex` pada patch app-state

- Fakta proto tercatat: `SyncdPatch` field 8 adalah `deviceIndex`
  (uint32). `AppStatePatchSpec.deviceIndex` (opsional, disanitasi
  bilangan bulat aman non-negatif) dicap ke field 8 oleh
  `AppStatePatcher` bila hadir; tanpa nilai, patch byte-identik
  dengan sebelumnya.

### D-1709-B — Status store (permukaan lokal)

- `extractStatusEntry` / `makeStatusStore` / `saveStatus` /
  `getStatuses` / `fetchStatuses` di `src/services/status-store.ts`:
  pesan tersimpan di chat `status@broadcast` terekstrak menjadi
  entri status; store terbatas (default 1000, eviksi tertua).

### D-1741-A — BugLogs (permukaan diagnostik lokal)

- `createBugLogs` di `src/diagnostics/bug-logs.ts`: membungkus
  metode publik objek socket-like; rejection/throw dicatat (nama
  metode + ringkasan argumen 60 char + status code + stack opsional)
  ke buffer cincin 50 entri, controller on/off runtime, error selalu
  di-rethrow apa adanya.

### D-1741-B/C/D — Protokol USync business / sidelist / feature

- Bentuk query tercatat: business = `<business>` berisi
  `<verified_name/>` + `<profile v='2'/>`, parser →
  `{ verifiedName, verifiedLevel, profileTag, pnJid }`; sidelist =
  `<sidelist addressing_mode='lid'/>`, elemen user delete
  `<sidelist type='delete'/>`, parser menerima tag `sidelist` /
  `side_list` → `{ type }`; feature = `<feature>` berisi satu elemen
  per nama di `USYNC_FEATURES` (11 nama tercatat), parser → peta
  `{ fitur: value }` atau `{ errorCode, errorText }` bila ada child
  `<error/>`. Builder/parser murni di
  `src/services/usync-protocols.ts`; transportnya USync tercatat
  milik `ContactsService` (`fetchBusinessInfo` / `fetchSidelistInfo`
  / `fetchDeviceFeatures`).

### D-1768-A — Kirim pesan ke channel (newsletter send parity)

- Keputusan (perintah Aunu): semua yang dapat dikirim ke chat biasa
  WAJIB dapat dikirim ke channel (`*@newsletter`) — termasuk tombol
  (interaktif native-flow beserta `cta_url`/`cta_copy`, tombol dan
  daftar warisan, a2ui), seluruh bentuk kaya (respons kaya AI, kartu
  tag kaya), seluruh stiker (stiker biasa, paket stiker), dan stiker
  bersuara (sound sticker, yang sebelumnya mustahil).
- Bentuk stanza tercatat (diturunkan dari dua preseden tercatat di
  pohon ini, bukan karangan): stanza `<message>` dengan attrs
  `{ to: <channel JID>, id: <message id>, type: stanzaTypeFor(kind) }`
  dan SATU child `<plaintext>` (attrs kosong) berisi byte proto pesan
  persis hasil `buildOutgoing` — preseden sisi terima D-1703-A
  (channel `<message>` dengan child `<plaintext>` di-decode
  `parseMessageProto`) dan preseden publish D-1704-C addendum 1
  (`buildChannelStatusPublishNode`: `<plaintext>` membawa byte proto
  pada stanza channel). `type` mengikuti pemetaan stanza yang sudah
  ada (`stanzaTypeFor`): media/stiker/stickerAudio/stickerPack =
  `media`, poll = `poll`, interaktif/tombol/daftar/kaya = `text`.
- TANPA enkripsi Signal: channel tidak pernah membangun sesi Signal
  dengan pengikut (premis HB-691/HB-746), jadi cabang channel di
  `MessagesService.sendOnce` adalah cabang KETIGA di samping grup
  dan 1:1 — ia tidak memanggil `encryptForGroup`/`encryptForPeer`
  sama sekali. Gerbang penolakan menyeluruh HB-746 di `send()`
  DICABUT oleh entri ini: penolakan itu ada karena target channel
  dulu jatuh ke cabang enkripsi 1:1 dan memproduksi dead letter
  permanen `messages/no-session`; dengan cabang plaintext khusus,
  alasan itu hilang. Commit store + dedup outbound tetap berjalan,
  dikunci pada JID channel, persis jalur lain (invarian C).
- Keputusan `<biz>` (DICATAT SADAR): apakah `<biz>` wajib pada stanza
  channel plaintext TIDAK tercatat di mana pun. Keputusan entri ini:
  bila `buildOutgoing` menandai `requiresBiz` (keluarga interaktif),
  sibling `buildBizCompanionNode` yang sama DIPASANG, mencerminkan
  `sendOnce` pada jalur Signal — `messageSecret` yang memicu syarat
  itu berjalan di dalam proto, sehingga tetap berfungsi di atas
  plaintext. Tanpa sibling itu risiko render-nya sama dengan yang
  terbukti pada katalog 4.3 (diterima server, tidak di-render).
- Paritas generate↔relay tetap SATU fungsi (invarian D):
  `content.ts`/`message-proto.ts` buta-tujuan menurut desain — tidak
  ada flag newsletter di keduanya; paritas channel datang murni dari
  pemakaian ulang `buildOutgoing` di cabang baru. Byte proto untuk
  channel WAJIB byte-identik dengan byte generate chat untuk konten
  yang sama; hanya pembungkus stanza yang berbeda.
- Derivasi path upload stiker newsletter (DICATAT): tabel tercatat
  D-1703-B punya image/video/document/audio(+ptt) tetapi tidak punya
  stiker. Pada tabel reguler `/mms/`, stiker memakai path GAMBAR
  (`sticker: '/mms/image'` — stiker diunggah sebagai gambar, field
  deskriptornya identik dengan gambar). Menerapkan struktur yang
  sama pada tabel newsletter: stiker newsletter =
  `/newsletter/newsletter-image` (path gambar newsletter tercatat).
  Ini derivasi dari struktur tabel tercatat, BUKAN pola URL baru.
- Sound sticker ke channel: port unggah `SoundStickerUploadPort`
  diperluas minimal dan kompatibel-mundur dengan parameter opsi
  opsional ketiga `{ newsletter?: boolean }`; bila target
  `sendSoundSticker` terklasifikasi newsletter, KEDUA unggahan
  (stiker 'sticker' + audio 'audio'/'ptt') membawa flag newsletter.
  Target chat tidak berubah perilakunya (tanpa flag).
- Aturan pengalamatan: target adalah alamat channel itu sendiri;
  set PN-only (`PN_ONLY_CONTENT_KINDS`) tidak menahan alamat
  newsletter (hanya alamat `user-lid` yang ditahan) — terverifikasi
  pada `assertAddressable`, jadi kind PN-only (interaktif dkk.)
  tetap dapat dikirim ke channel.
- Status vektor: terverifikasi dengan memakai ulang vektor per-kind
  yang sudah ada — byte proto channel harus sama persis dengan
  vektor generate kind-nya: `text-conversation-basic` (teks),
  `interactive-card-biz-basic` (tombol native URL/copy-code, plus
  bukti sibling `<biz>`), `ai-rich-basic` (respons kaya AI),
  `rich-tag-card-basic` (kartu tag kaya), `sticker-basic` (stiker),
  `sticker-pack-basic` (paket stiker), `sticker-audio-basic`
  (stiker bersuara). Uji pembuktiannya di
  `test/fix305-fold2-channel.test.mjs` (plaintext child deepEqual
  `buildOutgoing(content).protoBytes`, encryptCalls === 0, commit
  store di bawah JID channel, nol dead letter).

---

# Batch fix313-H — fitur konten yang belum dialokasikan

## HB-977 — View/react status pengguna (`status@broadcast`)

| Kolom | Isi |
|---|---|
| Nama bentuk | view / react status pengguna |
| Kunci publik | (bukan kunci konten) — `buildStatusViewReceiptNode` / `buildStatusReactionPlan` / `makeUserStatusInteractor` di `src/services/status-interactions.ts` |
| Bentuk wire | View = SATU stanza receipt `{tag:'receipt', attrs:{id, to:'status@broadcast', participant:<bentuk alamat penulis persis>, type:'read', t:<detik>, class:'status'}}` TANPA `addressing_mode` (menambahkannya membuat stanza diterima tapi view tidak pernah tampil). React = daftar audiens `statusJidList=[penulis, sendiri]` SATU domain saja (keduanya `@lid` ATAU keduanya `@s.whatsapp.net`); participant adalah bentuk penulis persis dari pesan masuk; TANPA `addressing_mode`; audiens campuran di-ACK tapi penulis tidak pernah melihat reaksi. Status sendiri di-skip (pemilik tidak pernah tampil sebagai viewer/liker statusnya sendiri) |
| Aturan generate | id + penulis wajib string tidak kosong; penulis wajib alamat pengguna (PN/LID); cap waktu detik integer non-negatif; domain campuran pada react ditolak `status-interactions/mixed-domain`; status sendiri ditolak `status-interactions/own-status` |
| Syarat relay | — (receipt adalah stanza, bukan konten proto; react adalah rencana pengalamatan untuk jalur kirim broadcast milik host — jalur kirim pesan pohon menolak target broadcast) |
| Status vektor | Terverifikasi — vektor `status-view-receipt` di bawah + tes `test/fix313-h-features.test.mjs` |

Vektor (bentuk node, bukan proto):

```json
{
  "name": "status-view-receipt",
  "shape": "view status pengguna",
  "node": { "tag": "receipt", "attrs": { "id": "STATUS1", "to": "status@broadcast", "participant": "628111@s.whatsapp.net", "type": "read", "t": "1700000000", "class": "status" } },
  "notes": "Receipt view status: class 'status', tanpa addressing_mode. participant adalah bentuk penulis persis."
}
```

## HB-978 — Builder `externalAdReply`

| Kolom | Isi |
|---|---|
| Nama bentuk | external ad reply context (builder objek) |
| Kunci publik | (bukan kunci konten) — `buildExternalAdReplyContext` di `src/services/external-ad-reply.ts` |
| Bentuk tercatat | Builder mengambil opsi `{title, body, thumbnailUrl, sourceUrl, mediaType, renderLargerThumbnail, showAdAttribution}` dan mengembalikan objek `{contextInfo: {externalAdReply: {...opsi}}}` — bentuk pengembalian inilah kontrak tercatatnya. NOMOR field proto sub-pesan ad reply di dalam contextInfo TIDAK tercatat di pohon — enkode byte = **PARTIAL / wire-unrecorded**; modul tidak membangun byte proto dari objek ini |
| Aturan generate | Setiap field opsional divalidasi di batas (string tidak kosong; mediaType integer non-negatif; flag boolean); objek opsi tanpa satu pun field ditolak `content/invalid-external-ad-reply`; field yang tidak dipasok tidak pernah diberi nilai bawaan karangan |
| Syarat relay | Mengikuti konten pembawa yang dipilih host |
| Status vektor | Terverifikasi (lokal) — vektor `external-ad-reply-context` |

Vektor:

```json
{
  "name": "external-ad-reply-context",
  "shape": "external ad reply context (builder objek)",
  "object": { "contextInfo": { "externalAdReply": { "title": "Judul", "sourceUrl": "https://example.test/ad", "mediaType": 1, "renderLargerThumbnail": true, "showAdAttribution": true } } },
  "notes": "Hasil builder atas opsi {title, sourceUrl, mediaType:1, renderLargerThumbnail:true, showAdAttribution:true}; field yang tidak dipasok (body, thumbnailUrl) tidak muncul."
}
```

## D-2387-A — Group status (status di dalam grup): field 66 + wrapper 103 + meta stanza

| Kolom | Isi |
|---|---|
| Nama bentuk | group status post / add-on |
| Kunci publik | (bukan kunci konten) — flag `groupStatus` pada masukan berkonten (`Contextual` + faset akar teks, `src/services/message-proto.ts`), opsi `groupStatus` pada `buildMessageProto`/`buildOutgoing`, helper `withGroupStatus` / `groupStatusOf` / `buildGroupStatusMetaNode` (`src/services/content.ts`), `ParsedMessage.groupStatus`, `StoredMessage.groupStatus` |
| Bentuk tercatat | HB-795 addenda 87/89: **ContextInfo field 66** `isGroupStatus` dicap pada pesan dalam; bentuk *post* dibungkus **Message field 103** (`groupStatusMessage`, pesan dalam di field 1); bentuk *add-on/protocol* (reaction, pollVote, secretEncryptedMessage, pin, senderKeyDistribution, delete, disappearingSetting, limitSharing, memberLabel, statusMention, chatTheme, appStateSyncKeyRequest, sharePhoneNumber — dinilai menembus lapisan forward) TIDAK dibungkus; stanza membawa `<meta is_group_status="true"/>` untuk keduanya (digabung ke meta pendamping bentuk bila ada); messageContextInfo (Message field 35) berada DI LUAR wrapper; conversation polos menjadi extendedText di dalam wrapper; receipt balasan memakai kelas `type="status"`; kiriman ber-flag ke target non-grup ditolak `messages/invalid-input` |
| Aturan generate | `groupStatus` bila hadir wajib boolean — selain itu penolakan terstruktur `content/invalid-group-status` di batas konteks / `content/invalid-options` pada opsi builder; wrapper tanpa pesan dalam field 1 ditolak `content/invalid-group-status` saat parse |
| Syarat relay | Byte-identik: parse membuka wrapper 103 dan menandai konten + hasil parse; relay membangun ulang wrapper/flag/meta dari tanda itu (meta stanza untuk add-on tanpa jejak proto) |
| Status vektor | Terverifikasi — vektor `group-status-post` + `group-status-addon` di bawah; tes `fix330-fix1420-group-status-wire` + `fix330-fix1435-group-status-addon-receipt` |

Vektor:

```json
{
  "name": "group-status-post",
  "shape": "group status post (wrapped)",
  "content": { "extendedText": { "text": "halo grup", "groupStatus": true } },
  "hex": "ba06150a1332110a0968616c6f20677275708a0103900401",
  "notes": "Field 103 membungkus pesan dalam (field 1); extendedText field 6 dengan contextInfo field 17 memuat field 66 = 01. Teks polos {text:'halo', groupStatus:true} menjadi extendedText di dalam wrapper: ba06100a0e320c0a0468616c6f8a0103900401."
}
```

```json
{
  "name": "group-status-addon",
  "shape": "group status add-on (unwrapped)",
  "content": { "reaction": { "key": { "chat": "120363000000000000@g.us", "id": "GS1", "fromMe": false, "participant": "628222@s.whatsapp.net" }, "text": "ok", "groupStatus": true } },
  "hex": "f2023d0a370a1731323033363330303030303030303030303040672e757310001a03475331221536323832323240732e77686174736170702e6e657412026f6b",
  "notes": "Reaction (Message field 46) tanpa wrapper 103 dan tanpa field 66; tanda group-status hanya pada meta stanza is_group_status dan record lokal."
}
```

<!-- fragment fix313: penutupan D-1475-A + entri historySyncNotification -->

## D-1475-A — add-on edit terenkripsi-rahasia: nomor field TERCATAT (menutup PARTIAL)

Fase support-all sisa 3.0.13 membedah skema referensi bersih dan mencatat
nomor field yang selama ini hilang: pesan pembawa membawa sub-pesan
`secretEncryptedMessage` pada **field 82**. Layout sub-pesannya:
`targetMessageKey` = 1 (MessageKey), `encPayload` = 2 (bytes),
`encIv` = 3 (bytes), `secretEncType` = 4 (varint; EVENT_EDIT=1,
MESSAGE_EDIT=2, MESSAGE_SCHEDULE=3, POLL_EDIT=4, POLL_ADD_OPTION=5),
`remoteKeyId` = 5 (string). Parser `parseCore`
(`src/services/message-proto.ts`) kini mencatat field ini sebagai kunci
konten `secretEncryptedMessage`, dan `encodeShape` menulisnya kembali
dengan layout identik — paritas generate↔relay satu fungsi (invarian D).
Hook terima `MessagesService.processEncryptedEdit` dengan demikian live
penuh lewat jalur dekripsi → commit biasa: add-on MESSAGE_EDIT yang
terdekripsi memancarkan `messages.update`, kegagalan dekripsi memancarkan
`messages.decrypt-failure` terstruktur. Status entri ini: **penuh**
(bukan PARTIAL lagi).

Vektor emas: `test/fix313-i-addon.test.mjs` — round-trip build→parse
node identik; tag field 82 wire-type 2 (varint tag `[0x92, 0x05]`);
faset absen tetap absen; terima ujung-ke-ujung memancarkan
`messages.update` untuk kunci target.

## Notifikasi sinkronisasi riwayat (`historySyncNotification`) — terima saja

| Kolom | Isi |
|---|---|
| Nama bentuk | history sync notification (protocol, receive) |
| Kunci publik | `historySyncNotification` pada `ContentInput` (`HistorySyncNotificationInput`, `src/services/message-proto.ts`) |
| Bentuk proto | `ProtocolMessage` type 5 (HISTORY_SYNC_NOTIFICATION) membawa sub-pesan pada field 6: `fileSha256`=1, `fileLength`=2, `mediaKey`=3, `fileEncSha256`=4, `directPath`=5, `syncType`=6, `chunkOrder`=7, `originalMessageId`=8, `progress`=9, `oldestMsgInChunkTimestampSec`=10, `initialHistBootstrapInlinePayload`=11, `peerDataRequestSessionId`=12 |
| Aturan generate | TIDAK ada jalur generate: bentuk ini terima saja. `encodeShape` menolaknya lewat `unknown-shape` yang sudah ada — tidak ada enkode yang dikarang |
| Syarat relay | Tidak berlaku (tidak pernah di-relay sebagai pesan chat) |
| Perutean | `MessagesService` mengarahkan konten ini ke prosesor riwayat terinjeksi (`historySyncProcessor`) sesudah dedup dan TIDAK meng-commit-nya sebagai pesan chat; tanpa prosesor ter-wire, perilaku lama utuh. Pemrosesan dokumennya di `HistorySyncService` (`src/services/history-pipeline.ts`) + dekoder `src/services/history-proto.ts`; unduhan memakai tipe media `md-msg-hist` |
| Status vektor | Terverifikasi (lokal) — vektor emas di `test/fix313-j-history.test.mjs` (dokumen HistorySync via ProtoWriter + deflate zlib; jalur inline; jalur unduh downloader palsu; tracker status) |

<!-- batch 3.0.25 kelompok K: alokasi delta HB-1062, HB-1074, HB-1075, HB-1049 add. 1-2 -->

## Daftar siaran sender-key + skema `business_broadcast_list` (HB-1062)

| Kolom | Isi |
|---|---|
| Nama bentuk | Kirim daftar siaran sender-key dan sinkron app-state daftar siaran bisnis |
| Kunci publik | `BroadcastListRelay` / `broadcastListSend` (`src/services/relay-extras.ts`); `broadcastListSetSpec` / `broadcastListRemoveSpec` / `broadcastListEventFromAction` (`src/services/appstate.ts`) |
| Bentuk tercatat | Daftar dialamatkan sebagai satu chat `<id>@broadcast` dan di-fanout gaya sender-key seperti grup: distribusi sender-key ke perangkat anggota lebih dulu, lalu satu stanza sender-key ke alamat daftar. Bentuk retry tercatat: stanza dikirim ulang dengan `to` menamai daftar dan `participant` menamai satu perangkat, tanpa node participants. Skema app-state `business_broadcast_list` berada di koleksi `regular` apiVersion 1, mutasi SET/REMOVE; phash adalah fold LT patcher biasa. Event `broadcast-lists.upsert` / `broadcast-lists.delete` |
| Aturan generate | Alamat daftar wajib alamat broadcast digit (kanonis tanpa nol depan); perangkat anggota 1..1024 alamat pengguna (sufiks perangkat dipertahankan, dedupe bentuk perangkat penuh); konten dibangun sekali lewat builder bersama, distribusi yang gagal dicatat dan kirim tetap berjalan (retry adalah jalur pemulihan perangkat yang belum terdistribusi). Mutasi app-state: indeks `['business_broadcast_list', id]`, koleksi `regular`, apiVersion 1 |
| Batas jujur | Nomor field SyncActionValue dan layout aksi dalam skema ini TIDAK tercatat di ledger — builder spec menerima byte aksi tercatat dari pemanggil (`actionField` + `actionInner`) dan tidak mengarang nomor field. Kepala indeks mengikuti konvensi indeks skema tercatat pohon ini (nama skema). Bentuk stanza sender-key/distribusi berada di balik port pengirim; lapisan ini memiliki vonis alamat dan urutan distribusi→kirim |
| Syarat relay | Stanza sender-key tunggal ke alamat daftar; retry per perangkat tanpa node participants |
| Status vektor | Terverifikasi (lokal) — `test/fix325-k-broadcast-list-sender-key.test.mjs` (urutan distribusi→kirim, kegagalan distribusi tercatat, bentuk retry, spec SET/REMOVE, derivasi event) |

## Builder `bottom_sheet` untuk messageParamsJson native flow (HB-1074)

| Kolom | Isi |
|---|---|
| Nama bentuk | Parameter bottom sheet native flow |
| Kunci publik | `buildBottomSheetParams` / `buildBottomSheetFlow` / `validateBottomSheetParams` (`src/services/native-flow.ts`) |
| Bentuk tercatat | Objek `bottom_sheet` di dalam `nativeFlowMessage.messageParamsJson` melipat semua tombol menjadi satu tombol pembuka sheet. Kunci tercatat: `list_title`, `button_title`, `in_thread_buttons_limit`, dan satu divider index per tombol terlipat |
| Aturan generate | Judul tidak kosong ≤256 karakter; tombol terlipat 1..256, tiap tombol membawa objek params-nya verbatim plus `divider_index` (bawaan posisi tombol; duplikat ditolak); `in_thread_buttons_limit` integer aman 0..jumlah tombol (bawaan 0 = semua terlipat). JSON kanonis ≤64 KB. Validator relay (`prepareNativeFlowMessageForRelay`) menerapkan vonis yang sama bila messageParamsJson membawa `bottom_sheet` |
| Batas jujur | Nama kunci divider (`divider_index`) dan nama tombol pembuka tidak tercatat di ledger di luar frasa "satu divider index per tombol" — builder flow menerima nama pembuka dari pemanggil dan tidak mengarang bawaannya |
| Syarat relay | Node `<biz>` dan stempel mengikuti syarat kartu interaktif induknya |
| Status vektor | Terverifikasi (lokal) — `test/fix325-k-bottom-sheet.test.mjs` (JSON kanonis, penolakan bentuk rusak, vonis relay) |

## Sub-pesan primitif rich tercatat-byte: code/table/latex/inlineImage (HB-1075)

| Kolom | Isi |
|---|---|
| Nama bentuk | Sub-pesan metadata rich sebagai byte tercatat |
| Kunci publik | `richCodeSubmessage` / `richTableSubmessage` / `richLatexSubmessage` / `richInlineImageSubmessage` (`src/services/message-proto.ts`) |
| Bentuk proto | Mengikuti entri Respons kaya AI: metadata per jenis pada sub-pesan — image 4, code 5, table 6, latex 8. Nilai messageType tercatat katalog ini: TEXT 2, CODE 5 (vektor `ai-rich-unified`) |
| Aturan generate | Byte metadata wajib sub-pesan tercatat yang well-formed protobuf, 1..262144 byte, dipertahankan persis byte pada relay (paritas generate↔relay satu fungsi). Builder code menstempel messageType 5 tercatat; builder table/latex/inlineImage menerima nilai messageType tercatat dari pemanggil karena katalog ini belum mencatatnya |
| Batas jujur | Bentuk dalam bertipe donor (code tertokenisasi, baris tabel, sumber latex, reelItem, carousel) tetap DEFERRED sesuai syarat adopsi HB-1075 sendiri — adopsi wajib vektor byte terverifikasi + bukti render sebelum primitif keluar dari daftar deferred di builder primitif; yang dialokasikan di sini adalah permukaan sub-pesan byte-tercatatnya beserta vektor paritasnya |
| Syarat relay | Mengikuti entri Respons kaya AI |
| Status vektor | Terverifikasi — vektor `ai-rich-recorded-submessages` |

Vektor:

```json
{
  "name": "ai-rich-recorded-submessages",
  "shape": "Respons kaya AI",
  "bytes": "8a06530801120808021a0448616c6f120908052a050801120178120a080632060a01611201621209080842050a03785e3212230804221f0a1d68747470733a2f2f6578616d706c652e696e76616c69642f692e706e67",
  "notes": "Sub-pesan teks 'Halo' + code (messageType 5, field 5 byte 0801120178) + table (messageType 6, field 6) + latex (messageType 8, field 8) + inlineImage (messageType 4, field 4). Byte metadata adalah sub-pesan tercatatnya; decode mengembalikan submessages utuh dan encode ulang menghasilkan byte yang sama (HB-1075)."
}
```

## Asosiasi pesan generik + live-photo MOTION_PHOTO (HB-1049 addenda 1+3)

| Kolom | Isi |
|---|---|
| Nama bentuk | Asosiasi pesan generik (`messageAssociation`) dan pasangan live-photo |
| Kunci publik | `validateMessageAssociation` / `parseMessageAssociationRecord` / `buildLivePhotoPairing` / opsi `association` pada `buildMessageProto` + `buildOutgoing`/`relayOutgoing` / faset kontekstual `pairedMediaType` / `video.motionPhotoPresentationOffsetMs` (`src/services/message-proto.ts`, `src/services/content.ts`) |
| Bentuk proto | MessageContextInfo field 35 membungkus `messageAssociation` pada field 10: MessageAssociation { associationType 1 (varint), parentMessageKey 2 (MessageKey), messageIndex 3 (varint, opsional) } — nomor tercatat dari skema donor dan terkorroborasi tag terenkode (field 10 = tag 82; sub-field 1/2/3 = tag 8/18/24). Nilai enum tercatat: STICKER_ANNOTATION 11, MOTION_PHOTO 12, POLL_ADD_OPTION 20, ORIGINAL_IMAGE_DUAL_UPLOAD 24 (tabel 0..24). Penandaan paired-media: ContextInfo field 59 (tag 472), enum PairedMediaType MOTION_PHOTO_PARENT 5 / MOTION_PHOTO_CHILD 6. Offset presentasi: VideoMessage field 29 (tag 232), `motionPhotoPresentationOffsetMs` |
| Aturan generate | Tipe wajib nama tercatat atau nilai enum mentah 0..2^31-1; kunci induk mengambil vonis kunci pesan penuh; `messageIndex` integer aman ≥0 bila dinyatakan; asosiasi yang menamai induk album ditolak (`content/invalid-association`) — keanggotaan album adalah mekanisme induknya sendiri. `pairedMediaType` hanya nilai pasangan tercatat 5/6 (selain itu `content/invalid-paired-media`). Offset live-photo integer aman 0..3600000 |
| Aturan parse | Asosiasi wire yang malformed (tipe di luar domain, kunci induk tak lengkap/bukan alamat chat) terbaca absen, tak pernah melempar pada data wire; `messageIndex` di luar domain hitungan terbaca absen. `pairedMediaType` wire selain 5/6 terbaca absen. Offset wire di atas plafon terbaca absen |
| Batas jujur | Kontainer motion_jpeg (segmen APP1 XMP + MP4 tempel) hanya tercatat nama segmennya; byte paketnya tidak dikarang. Penerimaan server live atas byte asosiasi belum terverifikasi — bentuk mengikuti fakta skema tercatat |
| Syarat relay | Asosiasi bertahan pada relay: opsi `association` pemanggil menang, selain itu asosiasi hasil parse dibangun ulang; penandaan paired-media dan offset bertahan lewat konteks/field yang sama (paritas generate↔relay satu fungsi) |
| Status vektor | Terverifikasi — vektor `message-association-motion-photo` + `paired-media-motion-photo-pair` di bawah; `test/fix326-b6-message-association-wire-numbers.test.mjs` |

Vektor:

```json
{
  "name": "message-association-motion-photo",
  "shape": "Asosiasi pesan generik",
  "bytes": "0a04736174759a022a5228080c12220a1536323832323240732e77686174736170702e6e657410011a07504152454e54311802",
  "notes": "Teks 'satu' + MessageContextInfo (field 35) berisi messageAssociation (field 10): associationType 12 (MOTION_PHOTO), parentMessageKey PARENT1 dari 628222@s.whatsapp.net (fromMe), messageIndex 2. Round-trip parseMessageProto mengembalikan asosiasi yang sama; relay membangun byte yang sama."
}
```

```json
{
  "name": "paired-media-motion-photo-pair",
  "shape": "Pasangan live-photo",
  "bytes": "4a85010a2a68747470733a2f2f6d6d672e77686174736170702e6e65742f762f7436322e373131382d32342f6162631209766964656f2f6d70341a200101010101010101010101010101010101010101010101010101010101010101322002020202020202020202020202020202020202020202020202020202020202028a0103d80306e801b009",
  "notes": "Video anak live-photo: ContextInfo (field 17) berisi pairedMediaType 6 (MOTION_PHOTO_CHILD, field 59) dan VideoMessage field 29 motionPhotoPresentationOffsetMs 1200. Induknya gambar ber-pairedMediaType 5 (MOTION_PHOTO_PARENT). Round-trip parse mengembalikan kedua faset."
}
```

## Kontainer `UnCountedAssociatedMessageList` (HB-1049 addendum 2)

| Kolom | Isi |
|---|---|
| Nama bentuk | Daftar pesan terasosiasi tak-terhitung |
| Kunci publik | `buildUnCountedAssociatedMessageList` / `parseUnCountedAssociatedMessageList` / varian `buildUnCountedAssociatedMessageBytesList` / `parseUnCountedAssociatedMessageBytesList` / `uncountedEntryFromContent` (`src/services/message-proto.ts`) |
| Bentuk proto | Tercatat dari sinkron skema: `messages` 1 (repeated WebMessageInfo), `parentMessage` 2 (MessageKey), `associationType` 3 (enum asosiasi yang sama dengan addendum 1). Entri WebMessageInfo mengikuti layout yang dicatat lapisan riwayat: key 1, message 2, messageTimestamp 3, status 4, participant 5, pushName 19, messageSecret 49 |
| Aturan generate | Entri 1..512 (wire tidak membawa hitungan; permukaan tetap berbatas); byte pesan entri wajib proto pesan well-formed menurut parser bersama (≤1 MiB) sehingga relay tidak pernah membawa byte yang generate tolak; kunci entri/induk mengambil vonis kunci pesan penuh; associationType mengikuti tabel addendum 1 |
| Batas jujur | Varian WithMessageBytes hanya tercatat sebagai saudara daftar-bytes kontainer ini; penomoran induk/tipe-nya mengikuti layout tercatat kontainer induk |
| Syarat relay | Kontainer ini bukan pesan chat; paritasnya adalah round-trip encode↔parse byte-identik |
| Status vektor | Terverifikasi — vektor `uncounted-associated-basic` |

Vektor:

```json
{
  "name": "uncounted-associated-basic",
  "shape": "UnCountedAssociatedMessageList",
  "bytes": "0a2b0a210a1536323832323240732e77686174736170702e6e657410011a064348494c443112060a047361747512220a1536323832323240732e77686174736170702e6e657410011a07504152454e5431180c",
  "notes": "Satu entri WebMessageInfo (key CHILD1 dari 628222@s.whatsapp.net, pesan teks 'satu'), parentMessage PARENT1, associationType 12 (MOTION_PHOTO). Decode mengembalikan entri, induk, dan tipe persis; encode ulang menghasilkan byte yang sama (HB-1049 addendum 2)."
}
```

## HB-1088 allocation — Message fields 128-131 + modern invite/status kinds (batch 3.0.28)

Bentuk wire dari proto donor farmed (WAProto encode/decode), dialokasikan
sebagai jenis konten encode+parse:

| Kunci konten publik | Field Message | Bentuk proto |
|---|---|---|
| `splitPaymentUpdate` | 128 | splitId 1 (string), participantJid 2 (string) |
| `music` | 129 | embeddedMusic 1 (EmbeddedMusic: musicContentMediaId 1, songId 2, author 3, title 4, artworkDirectPath 5, artworkSha256 6, artworkEncSha256 7, artistAttribution 8, countryBlocklist 9, isExplicit 10, artworkMediaKey 11, musicSongStartTimeInMs 12, derivedContentStartTimeInMs 13), songUri 2, artworkUri 3, style 4, contextInfo 5, lyrics 6 (lines 1: startTimeInMs 1, endTimeInMs 2, text 3, wordOffsets 4: startIndex 1, endIndex 2, startOffsetMs 3, endOffsetMs 4) |
| `statusLinkPreview` | 130 | style 1 (AUTO 0, COMPACT 1, FULL 2, IMMERSIVE 3) |
| `botPlatformRegistrationSuccess` | 131 | FutureProofMessage: message 1 |
| `botForwarded` | 104 | BotForwardedMessage: message 1 (jalur rich tag card HB-604 tetap didahulukan pada parse) |
| `newsletterAdminInvite` | 78 | newsletterJid 1, newsletterName 2, jpegThumbnail 3, caption 4, inviteExpiration 5, contextInfo 6 |
| `statusNotification` | 98 | responseMessageKey 1, originalMessageKey 2, type 3 (UNKNOWN 0, STATUS_ADD_YOURS 1, STATUS_RESHARE 2, STATUS_QUESTION_ANSWER_RESHARE 3, STATUS_GROUP_STATUS_REPLY 4) |
| `statusQuoted` | 109 | type 1 (QUESTION_ANSWER 1), text 2, thumbnail 3, originalStatusId 4 (MessageKey) |
| `statusStickerInteraction` | 110 | key 1 (MessageKey), stickerKey 2, type 3 (UNKNOWN 0, REACTION 1) |
| `newsletterFollowerInvite` | 113 | newsletterJid 1, newsletterName 2, jpegThumbnail 3, caption 4, contextInfo 5 |

Aturan generate: enum di luar domain tercatat ditolak terstruktur;
newsletterJid wajib alamat newsletter digit; wrapper (104/131) wajib
membawa message dan menghormati cap kedalaman konten. Parse menormalkan
ke domain encoder yang sama. `groupStatusReaction` dan
`groupStatusAttribution` TIDAK dialokasikan: tidak ada di proto donor
(klaim donor ketiga tanpa bentuk proto) — tetap utang tercatat.

StickerPackMessage (field 86) dilengkapi faset upload tercatat:
fileEncSha256 7, mediaKey 8, directPath 9, mediaKeyTimestamp 13,
trayIconFileName 14, thumbnailDirectPath 15, thumbnailSha256 16,
thumbnailEncSha256 17, thumbnailHeight 18, thumbnailWidth 19,
imageDataHash 20, stickerPackSize 21, stickerPackOrigin 22.
Builder paket: `src/services/sticker-pack.ts` (rakit zip stored,
validasi WebP, upload lewat port media host).

Status vektor: terverifikasi round-trip encode↔parse di
`test/fix328-feat-modern-kinds.test.mjs`.

### HB-795 addendum 100 — Reporting token: DEFERRED (batch 3.0.31, fix1470 PARKIR)

- Fakta pengerasan ekstraksi tercatat dari donor farmed
  (run-3048): rekursi wrapper dengan cap kedalaman 100,
  guard tag uint32 (`tag.value > 0xffffffff` ditolak,
  `fieldNum = tag.value >>> 3`, `fieldNum < 1` ditolak),
  guard overflow panjang (`len.value > data.length -
  valStart`), varint unsigned ≤10 byte.
- Yang BELUM tercatat: tabel field ekstraksi konten,
  derivasi token (input HKDF/HMAC + info string), dan
  bentuk node reporting pada relay. Tanpa ketiganya,
  derivasi token tidak dapat dialokasikan tanpa
  mengarang perilaku wire (invarian D; sejalan catatan
  DEFERRED HB-795 addendum 90 di atas).
- Status: permukaan reporting-token **tidak dialokasikan**
  di 3.0.31; relay berjalan tanpa reporting token
  (diterima server). Alokasi menunggu fakta wire
  tercatat dari bundle/live.

### HB-795 addendum 106 — `upiQrImageMessage`: DEFERRED (batch 3.0.31, fix1485 PARKIR)

- Bentuk record tercatat dari donor farmed (run-3053):
  `UpiQrImageMessage { optional ImageMessage
  imageMessage = 1; optional bool isPaymentRequest = 2; }`
  pada field Message 143 menurut donor tersebut.
- Nomor field 143 single-source (lineage donor itu);
  proto upstream tercatat baru sampai 142. Nomor byte
  wajib diverifikasi terhadap bundle WA Web sebelum
  dialokasikan (preseden D-1506-A: tidak ada nomor
  dikarang).
- Status: permukaan upiQr **tidak dialokasikan** di
  3.0.31; pesan masuk bentuk ini jatuh ke jalur tak
  dikenal yang sudah ada. Alokasi menunggu verifikasi
  nomor field dari bundle/live.
