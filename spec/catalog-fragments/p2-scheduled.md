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
