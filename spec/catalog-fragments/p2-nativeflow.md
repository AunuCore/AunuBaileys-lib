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
