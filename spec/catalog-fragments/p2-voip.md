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
