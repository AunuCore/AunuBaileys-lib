# Sesi Noise — Library WhatsApp Independen AunuCore v3

Status: Spesifikasi Fase 0 — draf kerja lokal
Tanggal: 27 November 2026

## 1. Tujuan

Dokumen ini menetapkan sesi Noise generasi v3: pola jabat tangan XX, suite kriptografi, penurunan kunci, verifikasi sertifikat server, guard bentuk pesan jabat tangan, manajemen penghitung, dan transisi ke transport terenkripsi. Dokumen ini adalah satu-satunya pengecualian, bersama dokumen audit string protokol, tempat konstanta fakta-wire tertentu boleh ditulis konkret karena wajib byte-identik.

## 2. Suite dan keadaan awal

- Pola jabat tangan: XX.
- Nama suite: `Noise_XX_25519_AESGCM_SHA256`.
- Nama suite di-NUL-pad menjadi tepat 32 byte; hasil padding itu adalah nilai hash awal sesi.
- Kurva pertukaran kunci: 25519. Enkripsi simetris jabat tangan dan transport: AES-256-GCM. Fungsi hash dan HKDF: SHA-256.

## 3. Prologue dan fungsi authenticate

Sebelum transport aktif, dua data di-authenticate secara berurutan:

1. Header aliran: TEPAT 4 byte (byte `WA` + versi protokol + versi kamus). Awalan routing (prefix `ED` + info routing) adalah framing wire saja yang mendahului header di aliran — awalan itu TIDAK pernah di-authenticate dan tidak pernah masuk hash berjalan (koreksi HB-716: meng-authenticate intro ber-routing membuat setiap jabat tangan ber-routing gagal MAC terhadap responder yang benar).
2. Kunci publik ephemeral klien.

Fungsi authenticate: `h := SHA-256(h ‖ data)`, dengan `h` adalah hash berjalan. Sesudah transport aktif, authenticate tidak dipakai lagi; pembaruan hash berjalan selama jabat tangan mengikuti aturan enkripsi/dekripsi Bagian 5.

## 4. HKDF dan mixIntoKey

- HKDF-SHA256 dengan: salt = hash/salt berjalan saat ini, info = string kosong, bahan kunci masukan sesuai konteks, keluaran 64 byte.
- Dari 64 byte keluaran: 32 byte pertama menjadi salt baru, 32 byte terakhir menjadi kunci cipher.
- Kedua arah jabat tangan berbagi kunci cipher jabat tangan yang sama dan **satu penghitung bersama**. Ini penyimpangan yang disengaja dari intuisi dua-arah dan wajib dipertahankan: penghitung tidak dipisah per arah selama jabat tangan.
- `mixIntoKey(dh)`: keluaran pertukaran kunci DH dipakai sebagai bahan kunci masukan HKDF di atas, salt diperbarui sesuai aturan keluaran, dan penghitung bersama direset ke 0.

## 5. Enkripsi dan dekripsi jabat tangan

- Algoritma: AES-256-GCM dengan kunci cipher jabat tangan saat ini.
- IV: 12 byte nol, dengan penghitung 32-bit big-endian ditulis pada 4 byte terakhir IV.
- Data terkait tambahan (AAD): hash berjalan sebelum enkripsi/dekripsi pesan yang bersangkutan.
- Sesudah enkripsi: hash berjalan diperbarui dengan ciphertext yang dihasilkan.
- Saat dekripsi: sesudah dekripsi berhasil, hash berjalan diperbarui dengan ciphertext yang diterima. Dekripsi yang gagal tidak memperbarui hash dan menggagalkan jabat tangan.
- Penghitung bertambah satu untuk setiap operasi enkripsi atau dekripsi jabat tangan, dari penghitung bersama yang sama, dan direset oleh setiap `mixIntoKey`.

## 6. Alur jabat tangan XX

Pesan jabat tangan berbentuk protobuf `HandshakeMessage`:

| Field | Nomor | Isi |
|---|---|---|
| `clientHello` | 2 | `{ ephemeral = 1 }` |
| `serverHello` | 3 | `{ ephemeral = 1, static = 2, payload = 3 }` |
| `clientFinish` | 4 | `{ static = 1, payload = 2 }` |

### Langkah 1 — klien mengirim clientHello

- Klien membangkitkan pasangan kunci ephemeral dan mengirim kunci publiknya.
- Klien meng-authenticate kunci publik ephemeralnya sendiri (Bagian 3).

### Langkah 2 — server membalas serverHello

- Klien mencampur (mix) kunci publik ephemeral server ke hash berjalan.
- Klien menjalankan `mixIntoKey(DH(ephemeral klien, ephemeral server))`.
- Klien mendekripsi field `static` serverHello → kunci identitas statis server.
- Klien menjalankan `mixIntoKey(DH(ephemeral klien, static server))`.
- Klien mendekripsi field `payload` → rantai sertifikat server (Bagian 7) dan memverifikasinya. Verifikasi gagal menggagalkan jabat tangan sebelum langkah 3.

### Langkah 3 — klien mengirim clientFinish

- Klien mengenkripsi kunci statis identitasnya sendiri dan mengirimnya sebagai field `static`.
- Klien menjalankan `mixIntoKey(DH(static klien, ephemeral server))`.
- Klien mengenkripsi payload klien (`ClientPayload`) dan mengirimnya sebagai field `payload`.
- Bentuk `ClientPayload` (terverifikasi terhadap skema wire yang ter-pin, HB-715 — bentuk Fase 0 sebelumnya SALAH: `passive = 2`, `userAgent = 3`, `webInfo = 5`/`webSubPlatform = 1` membuat payload ter-decode KOSONG di server): `username = 1` (varint), `passive = 3` (bool), `userAgent = 5` (pesan), `webInfo = 6` (pesan; `webSubPlatform = 4` di dalamnya), `pushName = 7` (string), `sessionId = 9` (fixed32; tidak dikomposisi klien ini), `connectType = 12` (varint), `connectReason = 13` (varint), `device = 18` (varint), `devicePairingData = 19` (pesan), `pull = 33` (bool), `lidDbMigrated = 41` (bool). Di dalam `userAgent`: `platform = 1`, `appVersion = 2`, `mcc = 3`, `mnc = 4`, `osVersion = 5`, `manufacturer = 6`, `device = 7`, `osBuildNumber = 8`, `phoneId = 9`, `releaseChannel = 10`, `localeLanguageIso6391 = 11`, `localeCountryIso31661Alpha2 = 12`. Semantik komposisi: identitas terdaftar → payload login (`passive`/`pull` true, `username` + `device` dari id identitas, `lidDbMigrated` false, tanpa data pairing); identitas belum terdaftar → payload registrasi (`passive`/`pull` false) dengan `devicePairingData`: `eRegid = 1` (big-endian 4 byte dari registrationId), `eKeytype = 2` (satu byte 0x05), `eIdent = 3` (kunci publik identitas bertanda tangan), `eSkeyId = 4` (big-endian 3 byte dari id signed pre-key), `eSkeyVal = 5`, `eSkeySig = 6`, `buildHash = 7` (MD5 dari string versi aplikasi "mayor.minor.patch"), `deviceProps = 8` (`os = 1`, `version = 2`, `platformType = 3`, `requireFullSync = 4`, `historySyncConfig = 5`). Default wire: `connectType = 1` (WIFI_UNKNOWN), `connectReason = 1` (USER_ACTIVATED), `userAgent.platform = 14` (WEB), `releaseChannel = 0`, `mcc`/`mnc` = `'000'`, `osVersion`/`osBuildNumber` = `'0.1'`, `device` = `'Desktop'`, locale `en`/kode negara dari opsi. Versi aplikasi (`userAgent.appVersion`) di-resolve saat connect dari sumber versi publik (auto-catch: fetch → ingatan monoton → lantai terbundel), kecuali di-pin eksplisit oleh host. Otoritas kesegaran adalah `client_revision` yang dilayani WA Web sendiri di `sw.js` (dicoba PERTAMA); sumber kedua adalah baris versi yang di-pin di berkas Defaults referensi. Lantai terbundel adalah `[2,3000,1056665813]` — versi yang terbukti baik untuk pairing per 1 Des 2026; pin lama `[2,3000,1043857760]` sudah ditolak server sebagai terlalu tua (405) dan tidak lagi dipakai sebagai lantai.

Penyelarasan payload HB-1035 addendum 14 (13 Des 2026) — perbandingan field-per-field terhadap payload companion sehat tercatat menemukan dan menutup beda berikut: (1) `webInfo.webSubPlatform` — kode tercatat `WEB_BROWSER = 0`, `APP_STORE = 1`, `DARWIN = 2`, `WIN_HYBRID = 3`, `MAC_HYBRID = 4`; companion desktop full-sync menyatakan kode hybrid. Opsi `syncFullHistory` (default **true**, default companion sehat) menggerakkan default hybrid `WIN_HYBRID (3)` untuk profil Desktop/Chrome klien ini; `syncFullHistory = false` menghasilkan `WEB_BROWSER (0)`; pin eksplisit `webSubPlatform` selalu menang. (2) `deviceProps.requireFullSync` mengikuti `syncFullHistory` kecuali di-pin eksplisit — sebelumnya selalu `false`, menyatakan companion limited-sync pada pairing. (3) `localeCountryIso31661Alpha2` hanya dikirim bila pemanggil menyatakannya (`countryCode`); default karangan `'ID'` dihapus. (4) `pushName` hanya dari opsi pemanggil; fallback ke nama identitas tersimpan dihapus. (5) `eIdent`/`eSkeyVal` membawa kunci publik **mentah 32 byte**; bentuk 33 byte berprefiks `0x05` dari provider dinormalisasi ke 32 byte mentah pada komposisi (sebelumnya tersalin verbatim ke `eSkeyVal`). Beda yang tersisa dan disengaja: `lidDbMigrated = false` pada payload login (sama dengan tercatat sehat pada dive HB-1035 — bukan diskriminator), `sessionId` (field 9) tetap tidak dikomposisi (tidak tercatat pada payload sehat yang teramati), `appVersion` dari resolver auto-catch (lantai terbundel di atas), `deviceProps.os = 'Chrome'` + `platformType = 1` + versi `{10,15,7}` (default tercatat), `passive`/`pull` true pada login dan false pada registrasi (sama dengan tercatat), `connectType = 1`, `connectReason = 1`, `platform = 14`, `releaseChannel = 0`, `mcc`/`mnc = '000'`, `osVersion`/`osBuildNumber = '0.1'`, `device = 'Desktop'`, `localeLanguageIso6391 = 'en'` (semua sama dengan tercatat).

## 7. Sertifikat server dan verifikasi

### 7.1 Bentuk

- Payload sertifikat adalah protobuf `CertChain`: `leaf = 1`, `intermediate = 2`.
- Setiap sertifikat adalah `NoiseCertificate`: `details = 1` (bytes), `signature = 2`.
- `Details` di dalam bytes details: `serial = 1` (varint), `issuerSerial = 2` (varint), `key = 3` (bytes), `notBefore = 4` (varint), `notAfter = 5` (varint). Susunan lama (`issuer`/`subject` string, `key = 5`, `issuerSerial = 6`) adalah kesalahan transkripsi yang menolak setiap sertifikat server live (HB-1020, 11 Des 2026).

### 7.2 Konstanta pin (fakta wire)

- Issuer root: `WhatsAppLongTerm1`
- Kunci publik root (hex): `142375574d0a587166aae71ebe516437c4a28b73e3695c6ce1f7f9545da8ee6b`
- Serial root: 0

Konstanta ini juga tercatat di dokumen audit string protokol.

### 7.3 Pemeriksaan wajib klien

Klien wajib memeriksa semuanya; satu kegagalan menggagalkan jabat tangan dengan error terstruktur:

1. Tanda tangan Ed25519 pada leaf sah terhadap kunci publik intermediate.
2. Tanda tangan Ed25519 pada intermediate sah terhadap kunci publik root yang di-pin.
3. Field `issuerSerial` pada intermediate sama dengan serial root yang di-pin (0).
4. Kunci identitas server yang dipakai untuk pemeriksaan langkah 2 pada Bagian 6 adalah kunci pada leaf yang terverifikasi, bukan kunci lain dari sumber lain.
5. Masa berlaku (`notAfter`) leaf dan intermediate belum lampau pada waktu verifikasi.

## 8. Guard bentuk serverHello

Sebelum dekripsi apa pun atas serverHello, bentuknya diperiksa:

- Field ephemeral tepat 32 byte.
- Field static tepat 48 byte: 32 byte kunci terenkripsi + 16 byte tag GCM.
- Field payload tidak kosong.

Semua kegagalan pada jalur jabat tangan — guard bentuk, dekripsi, penguraian protobuf, verifikasi sertifikat — menghasilkan error terstruktur deskriptif yang menyebut tahap dan penyebab terklasifikasi. Tidak ada error mentah dari lapisan kriptografi atau protobuf yang diteruskan ke pemanggil.

## 9. Transisi ke transport terenkripsi

Sesudah langkah 3 selesai:

- Jalankan HKDF dengan bahan kunci masukan kosong terhadap keadaan akhir jabat tangan, keluaran 64 byte.
- 32 byte pertama = kunci tulis (arah klien → server).
- 32 byte terakhir = kunci baca (arah server → klien).
- Penghitung per arah dimulai dari 0, terpisah untuk baca dan tulis (berbeda dari penghitung bersama selama jabat tangan).
- Enkripsi transport: AES-256-GCM, IV 12 byte nol dengan penghitung 32-bit big-endian arah yang bersangkutan pada 4 byte terakhir, tanpa AAD.
- Penghitung arah tulis tidak boleh dipakai ulang untuk kunci yang sama; sesi yang penghitungnya mendekati luapan 32-bit wajib menegosiasikan sesi baru, bukan membungkus penghitung ke nol.

## 10. Kesalahan dan pemulihan sesi

- Kegagalan jabat tangan adalah kegagalan koneksi, bukan kegagalan pairing permanen: mesin keadaan pairing (dokumen mesin keadaan pairing) memutuskan percobaan berikutnya dari klasifikasinya.
- Tidak ada fallback ke transport tanpa enkripsi, ke suite lain, atau ke verifikasi sertifikat yang dilonggarkan. Satu-satunya pemulihan adalah jabat tangan baru yang utuh.
- Rahasia sesi (kunci tulis/baca, salt akhir) tidak pernah dicatat ke log dan tidak pernah masuk payload kejadian.

## Hutang verifikasi

- ~~Nomor field `issuerSerial` pada `Details` sertifikat~~ — LUNAS (HB-1020, 11 Des 2026): `issuerSerial = 2`, `key = 3`, `notBefore = 4`, `notAfter = 5`; nomor field luar `HandshakeMessage` adalah `clientHello = 2`, `serverHello = 3`, `clientFinish = 4` (bukan 1/2/3).
- ~~Susunan lengkap `ClientPayload`~~ — LUNAS (HB-715, 1 Des 2026): susunan lengkap terverifikasi terhadap skema wire yang ter-pin dan tercatat di Bagian 6 Langkah 3; encoder/decoder di `src/kernel/session/proto.ts` dan komposer di `src/client/payload.ts` mengikuti susunan itu, dibuktikan vektor byte emas terhadap skema acuan.
- Apakah pemeriksaan masa berlaku sertifikat diterapkan server secara simetris terhadap sertifikat klien pada varian jabat tangan lain di luar XX adalah hutang verifikasi Fase 2; v3 hanya menetapkan alur XX.
