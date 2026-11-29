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
