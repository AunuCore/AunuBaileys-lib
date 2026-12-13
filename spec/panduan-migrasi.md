# Panduan Migrasi Auth-State ke v3

Status: Fase 3 — konverter sesi (`src/migration/`)
Bahasa: dokumen ini Bahasa Indonesia; kode dan komentar kode Bahasa Inggris.

Dokumen ini adalah panduan pemakai untuk memindahkan auth-state dari
format direktori multi-berkas pendahulu ke store v3, memakai konverter
di `src/migration/`. Matriks kehilangan di sini selaras dengan
`spec/migration-map.md` Bagian 7.

Catatan kebijakan nama: sesuai `spec/migration-map.md` Bagian 2, nama
konkret permukaan lama (nama paket, nama fungsi, nama produk pihak
ketiga) **tidak ditulis di pohon ini**, dalam kapitalisasi apa pun.
Yang dirujuk di sini hanyalah *format berkas* auth-state pendahulu —
itu fakta data yang harus dibaca konverter — dan nama-nama v3.

## 1. Format sumber yang dibaca

Satu direktori auth-state pendahulu berisi:

- `creds.json` — satu objek JSON kredensial: pasangan kunci identitas
  penandatanganan, pasangan kunci noise statis, kunci pre-key
  bertanda, ID registrasi, rahasia ADV, info `me`, rincian akun,
  identitas peer yang ter-pin, dan sejumlah field metadata proses.
  Pasangan kunci berbentuk `{ public, private }`; setiap sisi boleh
  berupa string base64 atau objek Buffer ter-serial JSON
  (`{ type: 'Buffer', data: [...] }`) — keduanya diterima.
- Satu berkas JSON per entitas store:
  - `pre-key-{id}.json` — kunci pre-key satu-kali.
  - `session-{identifier}.json` — record sesi enkripsi per peer;
    identifier adalah JID dengan `:` diganti `-` dan `.` diganti `_`.
  - `sender-key-{groupId}__{sender}.json` — state kunci pengirim grup.
  - `app-state-sync-key-{keyId}.json` — kunci sinkronisasi state
    aplikasi (keyId base64url pada nama berkas).
  - `app-state-sync-version-{collection}.json` — versi state aplikasi
    per koleksi.
  - `lid-mapping-{pn}.json` — pemetaan nomor telepon ↔ LID.

## 2. Langkah pemakaian

Konverter adalah fungsi murni atas direktori sumber: ia membaca,
memvalidasi, dan mengembalikan hasil terstruktur — ia tidak menulis
apa pun ke store mana pun. Penulisan ke store v3 adalah langkah
terpisah yang eksplisit.

```ts
import { convertLegacyAuthState, applyMigration } from 'aunucore-v3/migration'

const result = await convertLegacyAuthState('/path/ke/auth-state-lama')

// Baca laporan per komponen SEBELUM menerapkan hasil.
for (const entry of result.report) {
	console.log(entry.component, entry.status, entry.detail)
}

const summary = await applyMigration(result, {
	credsStore,   // CredsStore v3 pemanggil
	signalStore,  // SignalStore v3 pemanggil
	identityMap   // opsional: IdentityMap klien, untuk pemetaan LID<->PN
})
```

Setelah `applyMigration`, buat klien v3 dengan `credsStore` dan
penyedia sinyal yang memakai `signalStore` yang sama. Karena info
`me` ikut berpindah, klien yang terhubung akan langsung mencapai
keadaan `registered` — **tanpa pairing ulang**.

**Prasyarat store tujuan kosong:** `applyMigration` menolak
(`migration/bad-targets`) bila `credsStore` atau `signalStore`
tujuan sudah memuat record apa pun — migrasi tidak pernah
menggabung diam-diam ke store akun lama. Siapkan store v3 baru
yang kosong untuk setiap migrasi.

Yang dilakukan `applyMigration`:

| Isi hasil konversi | Tujuan |
|---|---|
| Credentials | `CredsStore.save()` |
| Pasangan kunci identitas + ID registrasi | `SignalStore.saveIdentity()` / `saveRegistrationId()` |
| Pre-key satu-kali | `SignalStore.savePreKey()` |
| Pre-key bertanda | `SignalStore.saveSignedPreKey()` |
| Sesi per peer | `SignalStore.saveSession()` (alamat bentuk `name` / `name.device`) |
| Identitas peer ter-pin | `SignalStore.savePeerIdentity()` |
| State kunci pengirim grup | `SignalStore.saveSenderKeyState()` (kunci `own:{grup}` / `peer:{grup}:{pengirim}`) |
| Pemetaan LID↔PN | `IdentityMap.link()` — hanya bila pemanggil menyerahkan identity map |
| Kunci + versi sinkronisasi state aplikasi | **Tidak ditulis ke store** — lihat Bagian 4 |

Seluruh material kunci kredensial masuk v3 lewat satu titik
normalisasi kredensial v3; konverter tidak punya jalur normalisasi
kedua. Batas koleksi store v3 berlaku: komponen yang melampaui batas
ditolak per komponen dan tercatat di laporan, bukan terpotong diam-diam.

## 3. Laporan per komponen

Setiap komponen berakhir dengan tepat satu status di
`result.report`:

- `moved` — berpindah dan siap dimuat store v3.
- `rejected` — bentuk tidak dapat dipakai; alasan tertulis di laporan.
  Penolakan per entitas (misalnya satu berkas pre-key rusak) tidak
  menggagalkan sisa konversi.
- `lost-accepted` — tidak berpindah, dan itu keputusan yang dinyatakan
  di matriks Bagian 4, bukan kehilangan diam-diam.

Kegagalan pada `creds.json` sendiri bersifat fatal dan melempar error
terstruktur berkode `migration/*`:

| Kode | Arti | Jalur pemulihan |
|---|---|---|
| `migration/source-not-found` | Direktori sumber tidak ada / bukan direktori | Periksa path |
| `migration/corrupt-creds` | `creds.json` tidak terbaca / bukan JSON sah | Pulihkan salinan sehat, atau pairing ulang (Bagian 5) |
| `migration/bad-creds` | Field wajib hilang, tipe salah, atau material kunci gagal normalisasi v3 | Perbaiki field yang disebut di pesan error, atau pairing ulang |
| `migration/not-registered` | Creds lama bertanda belum terdaftar | Pairing ulang di v3 (Bagian 5) |
| `migration/bad-source` / `migration/bad-targets` | Argumen pemanggil salah | Perbaiki pemanggilan |

## 4. Matriks kehilangan

Selaras dengan `spec/migration-map.md` Bagian 7:

| Komponen sesi | Berpindah utuh? | Catatan konverter |
|---|---|---|
| Creds: kunci identitas penandatanganan | Ya | Lewat gerbang normalisasi material kunci v3 |
| Creds: kunci noise statis | Ya | Sama seperti di atas |
| Creds: ID registrasi, info `me`, rahasia ADV, rincian akun | Ya | Rincian akun berpindah byte-exact sebagai blob akun opak v3 |
| Kunci pre-key dan kunci bertanda | Ya | Sebagai data kunci ternormalisasi; berkas individual yang rusak ditolak per komponen |
| Sesi enkripsi per peer (PN) | Ya | Record berpindah verbatim sebagai data serial store v3 |
| Sesi enkripsi per peer (LID) dan pemetaan LID↔PN | Ya, bila tersimpan | Pemetaan diterapkan ke identity map klien bila pemanggil menyerahkannya; bila tidak tersimpan, pemetaan dibangun ulang dari lalu lintas |
| Sesi grup (kunci pengirim grup) | Ya, bila tersimpan dan bentuk record-nya terpetakan | Record yang bentuknya tidak terpetakan ke state kunci pengirim v3 ditolak per komponen; distribusi ulang kunci grup terjadi alami saat pesan grup berikutnya |
| State aplikasi (app-state) dan penanda sinkronisasi | Sebagian | Kunci dan versi berpindah **sebagai data hasil konversi** (`appStateSyncKeys`, `appStateSyncVersions`): kontrak SignalStore v3 saat ini tidak punya slot penyimpanan untuk keduanya, jadi `applyMigration` tidak dapat menyimpannya — pemanggil menyimpannya sendiri atau memasoknya ke penyedia kunci app-state. Penanda kemajuan sinkronisasi riwayat diatur ulang; sinkronisasi riwayat dapat terpicu ulang satu kali — bukan kehilangan data akun |
| Cache proses: cache media, cache metadata grup, dedup, antrean retry | Tidak, dan tidak perlu | Dilaporkan `lost-accepted`; cache dibangun ulang saat berjalan, antrean retry lama yang belum selesai tidak dipindahkan |
| Tantangan pairing yang sedang berjalan (termasuk pasangan kunci ephemeral pairing di creds) | Tidak | Dilaporkan `lost-accepted`; pairing yang belum selesai diselesaikan di lini lama atau dimulai ulang di v3 |
| Penunjuk kunci app-state aktif, penghitung id pre-key, metadata perangkat/platform di creds | Tidak | Dilaporkan `lost-accepted`; tidak ada padanannya di skema creds v3 dan tidak diperlukan untuk melanjutkan sesi |
| Creds yang rusak atau parsial di store lama | Tidak dijamin | Konverter menolak dengan error terstruktur per field; pairing ulang adalah jalur pemulihannya (Bagian 5) |

Kesimpulan matriks: sesi yang sehat berpindah tanpa pairing ulang.
Pairing ulang hanya untuk creds rusak/parsial dan pairing yang belum
selesai — keduanya dinyatakan eksplisit di laporan/error, bukan
ditemukan pemakai secara diam-diam.

## 5. Jalur pemulihan: pairing ulang untuk creds rusak

Bila konversi melempar `migration/corrupt-creds`,
`migration/bad-creds`, atau `migration/not-registered`:

1. Jangan paksa hasil parsial: tidak ada kredensial setengah yang
   ditulis konverter ke store mana pun — penolakan terjadi sebelum
   penerapan apa pun.
2. Bila tersedia salinan auth-state lama yang sehat (cadangan
   last-known-good), jalankan konverter pada salinan itu.
3. Bila tidak ada salinan sehat, lakukan pairing ulang di v3: buat
   klien dengan CredsStore v3 yang kosong, hubungkan, dan selesaikan
   tantangan pairing (pindai kode / kode pasangan) seperti pendaftaran
   baru. Sesi lama tidak dapat diselamatkan tanpa material kuncinya,
   dan v3 tidak mengarang material pengganti.
4. Setelah pairing ulang berhasil, buang direktori auth-state lama
   yang rusak agar tidak tertukar dengan state v3 yang baru.

## 6. Catatan keamanan dan batas

- Fixture uji di `test/fixtures/migration/` berisi kunci acak buatan
  khusus tes — bukan kredensial sungguhan — dan aman dibaca siapa pun.
- Konverter hanya membaca direktori sumber; ia tidak mengubah,
  memindahkan, atau menghapus berkas sumber.
- Berkas entitas dibatasi 1 MiB per berkas saat konversi; berkas yang
  lebih besar ditolak per komponen.
- Jangan menjalankan dua klien (lini lama dan v3) pada sesi yang sama
  secara bersamaan setelah migrasi: hentikan klien lama dulu, konversi,
  terapkan, lalu jalankan v3.
