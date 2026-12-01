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
| Status vektor | Terverifikasi pada perubahan yang sama — vektor `builder-button-basic`, `builder-button-url-copy`, `builder-buttonv2-basic`, `builder-carousel-basic`, `builder-airich-basic` (hex nyata dari encoder v3 sendiri, diisi pada perubahan yang sama). Catatan batch 3.0.3 (HB-616 add.2): sejak `build()` men-stamp `messageSecret` per-instans yang sama dengan yang dipakai `send()`, ketiga vektor keluarga interaktif di bawah adalah byte BENTUK tanpa field `messageSecret` penutup (field 51, 32 byte acak per instans builder); tes membandingkan byte penuh = vektor + field stamp dari secret yang dilaporkan hasil build |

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
