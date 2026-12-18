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
| `use-object-storage-auth-state` | `useObjectStorageAuthState(client, options?)` | Satu objek per entri, kunci objek berawalan `keyPrefix` (bawaan `auth:`); daftar via `listObjects(<prefix>)` | Host menyuntikkan klien objek minimal (`ObjectStorageClient`: `getObject`/`putObject`/`deleteObject`/`listObjects`); klien referensi in-tree `InMemoryObjectStorageClient` membuktikan kontraknya offline |

Alokasi object-storage (HB-1089): backend S3/R2-class
teralokasi di atas port klien objek minimal itu; D1/SQL-shaped
sudah tercakup backend SQL dan tidak memakai port ini.
Semantik konsistensi yang tercatat: put satu objek adalah
unit atomiknya (S3/R2 menjawab read-after-write untuknya),
tidak ada transaksi multi-kunci, dan tidak ada lock
antar-proses — antrean adapter menserialkan tulis satu
proses; proses kedua yang menulis namespace sama memerlukan
lock eksternal milik host (residu tercatat, bukan dijanjikan
backend). Kegagalan driver diteruskan lewat funnel backend
yang sama dengan backend lain; jawaban non-string dari klien
ditolak `auth-state/corrupt-record`.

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
