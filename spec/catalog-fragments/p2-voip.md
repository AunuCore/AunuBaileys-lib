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
  Elemen protokol untuk username mengikuti pola penamaan yang sama
  (`<status/>`, `<contact/>` → `<username/>`) — ini penurunan pola
  tercatat, BUKAN tangkapan wire username yang terverifikasi.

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
  (PARTIAL — elemen `<username/>` adalah penurunan pola, lihat di
  atas). Validasi format nama pengguna di sini adalah penjaga
  struktural LOKAL (aturan persis server tidak tercatat = DEFERRED).
  Menetapkan/mengklaim username (set/claim) = **DEFERRED** — tidak
  ada bentuk stanza set yang tercatat.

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

Vektor (jid diri tetap 111@s.whatsapp.net, pemanggil tetap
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
| Status Batch C (3.0.6) | Terbangun di atas fakta tercatat referensi paritas (entri lengkap + vektor di `spec/content-catalog.md` seksi D-1488-A): parse transisi diperkaya + normalisasi status (`parseCallEvents`), ACK stanza panggilan (`buildCallAckNode`), pembuatan link panggilan (`createCallLink`), mesin keadaan panggilan lokal + wiring facade opt-in (`registerCallServices`). TETAP deferred: stanza offer/accept/terminate keluar, protokol wire relay, format frame + negosiasi codec, implementasi mesin media |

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

### Query username USync (PARTIAL — pola tercatat, elemen diturunkan)

| Kolom | Isi |
|---|---|
| Nama bentuk | usync username query (pattern-derived) |
| Kunci konten publik | (bukan kunci konten) — fungsi `buildUsernameQueryNode`, kelas `UsernameService` di `src/services/username.ts` |
| Bentuk proto | Persis pola USync tercatat contacts.ts: `<iq to="s.whatsapp.net" type="get" xmlns="usync">` → `<usync context="interactive" mode="query" sid last="true" index="0">` → `<query><username/></query>` + `<list><user jid="…"/>…</list>`. Atribut `id` iq diisi facade sesi seperti pola pohon. Elemen `<username/>` adalah penurunan pola penamaan protokol (`<status/>`, `<contact/>`), BUKAN tangkapan wire terverifikasi — karena itu entri ini PARTIAL |
| Aturan generate | jid wajib string tidak kosong; maks 256 pengguna per query (batas tercatat pola USync pohon), daftar lebih besar di-batch seperti `onWhatsApp`; sid dari generator suntikan (bawaan acak 8 byte hex, sama seperti pola contacts.ts) |
| Syarat relay | Pengiriman lewat `SessionPort.query` pohon (node yang dibangun builder dikirim apa adanya); jawaban wajib iq sah (`requireIqResult`) dan membawa `<usync><list>` — selain itu `service/invalid-response` |
| Peringatan render | Parse jawaban mengikuti pola tercatat: per `<user>` di `<list>`, username dibaca dari teks anak `<username>`; pengguna tanpa anak itu menghasilkan `username: null` (tidak dikarang), pengguna yang tidak dijawab sama sekali tidak ditambah diam-diam |
| Aturan pengalamatan | Per jid pengguna di `<list>` |
| Status vektor | Terverifikasi (pola) — vektor `usync-username-query` |

Vektor (sid tetap '0123456789abcdef', satu pengguna tetap
628111@s.whatsapp.net; hex = encodeNode codec pohon atas node iq
sebelum facade mengisi atribut `id`):

```json
{
  "name": "usync-username-query",
  "shape": "usync username query (pattern-derived)",
  "bytes": "00f80819110304291679f801f80c797de56a6dfc03736964fc1030313233343536373839616263646566619b8f2df802f8026df801f801fc08757365726e616d65f80271f801f8030e0cfaff0362811103",
  "notes": "Membuktikan node query yang dibangun buildUsernameQueryNode untuk masukan ini identik byte-demi-byte dengan pola USync tercatat pohon."
}
```

### Validasi format nama pengguna (penjaga struktural LOKAL)

| Kolom | Isi |
|---|---|
| Nama bentuk | username format validation (local) |
| Kunci konten publik | (bukan kunci konten) — fungsi `validateUsernameFormat`, konstanta `USERNAME_MAX_LENGTH` di `src/services/username.ts` |
| Bentuk proto | Tidak ada |
| Aturan generate | Penjaga LOKAL: wajib string; sesudah trim wajib tidak kosong; panjang ≤ 64 (`USERNAME_MAX_LENGTH`); hanya karakter `[a-zA-Z0-9._-]`; tanpa spasi, tanpa `@`, tanpa karakter kontrol. Pelanggaran = `username/invalid-format` dengan konteks alasan. Aturan persis server (panjang minimum, karakter khusus, huruf besar/kecil, ketersediaan) TIDAK tercatat = DEFERRED; penjaga ini tidak mengklaim menerimanya |
| Status vektor | Terverifikasi oleh uji validasi di `test/phase2-voip.test.mjs` (tanpa vektor byte) |

### Menetapkan username (DEFERRED)

| Kolom | Isi |
|---|---|
| Nama bentuk | username set/claim (deferred) |
| Kunci konten publik | (bukan kunci konten) — method `setUsername` pada `UsernameService` melempar `username/deferred-wire-shape` |
| Bentuk proto | TIDAK ADA — bentuk stanza set/claim username tidak tercatat di pohon; tidak ada stanza yang dikarang |
| Status vektor | Terverifikasi oleh uji deferred di `test/phase2-voip.test.mjs` |
