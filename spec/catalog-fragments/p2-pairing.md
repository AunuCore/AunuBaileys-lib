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
6. Kode kustom: tepat 8 karakter dari alfabet pairing (lihat catatan alfabet di bawah).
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
- Alfabet kode pairing adalah Crockford Base32 `123456789ABCDEFGHJKLMNPQRSTVWXYZ`
  (32 simbol; yang dikecualikan hanya 0, I, O, U — digit 1–9 dan huruf L valid):
  kode di luar alfabet ini tidak dapat di-decode server (HB-906). Generate dan
  validasi kode kustom sama-sama dibatasi ke alfabet ini; aturan tercatat
  "8 karakter" tetap berlaku untuk panjangnya.

## Entri katalog

| Kolom | Isi |
|---|---|
| Nama bentuk | pairing code request (companion registration) |
| Kunci konten publik | `client.requestPairingCode(phone, customCode?) -> Promise<string>`; `client.cancelPairingCode() -> Promise<boolean>` |
| Bentuk proto | IQ `type=set` berisi node `link_code_companion_reg` stage `companion_hello` dengan nonce 1 byte NUL (lihat PARTIAL untuk layout child); jawaban IQ membawa ref pairing |
| Aturan generate | Nomor dinormalisasi dulu (6–15 digit, tanpa 0 di depan); kode kustom divalidasi tepat 8 karakter dari alfabet pairing Crockford Base32 atau di-generate dari alfabet yang sama; kredensial provisional diambil dari snapshot; kode hanya dikembalikan sesudah ref diterima |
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
