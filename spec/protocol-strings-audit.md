# Audit String Protokol dan Inventaris Lisensi Dependensi — Library WhatsApp Independen AunuCore v3

Status: Spesifikasi Fase 0 — draf kerja lokal
Tanggal: 27 November 2026

## 1. Tujuan

Dokumen ini adalah daftar resmi string fakta-wire yang dipertahankan byte-identik di generasi v3, masing-masing dengan alasan protokolnya, beserta inventaris lisensi dependensi v3.

Aturannya sederhana: string yang merupakan fakta wire — nilai yang wajib persis sama agar server menerima dan memahami koneksi — dipertahankan sebagai konstanta protokol terdokumentasi. String yang hanya branding atau penamaan bebas diganti dengan nama orisinal v3. Dokumen ini, bersama dokumen sesi Noise, adalah satu-satunya tempat di pohon v3 di mana konstanta fakta-wire tertentu yang sensitif boleh ditulis konkret.

Temuan string pihak ketiga di luar daftar dokumen ini adalah cacat yang harus diperbaiki.

## 2. Tabel string fakta-wire yang dipertahankan

| String / konstanta | Bentuk persis | Dipakai di | Alasan protokol |
|---|---|---|---|
| Penanda aliran | `WA` (2 byte ASCII) diikuti `0x06` dan `0x03` | Header aliran frame pertama | Server mengenali aliran dari byte ini; `0x06` = versi protokol aliran, `0x03` = versi kamus token. Mengubahnya berarti aliran ditolak |
| URL sumber versi aplikasi | `https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts` | Fetcher versi wire bawaan (`src/client/wa-version.ts`) — baris `const version = [x, y, z]` di-parse | Sumber KEDUA auto-catch (HB-715): versi yang di-pin di repo acuan; bisa tertinggal dari yang server minta (1 Des 2026: pin 1043857760 sudah ditolak 405) — URL adalah fakta operasional |
| URL service worker WA Web | `https://web.whatsapp.com/sw.js` | Fetcher versi wire bawaan (`src/client/wa-version.ts`) — `client_revision` di-parse menjadi `[2, 3000, revisi]` | Sumber UTAMA auto-catch (HB-715): revisi yang dilayani WA Web sendiri adalah otoritas kesegaran; dibaca dengan header minimal `sec-fetch-site: none` + user-agent Chrome |
| Awalan payload QR pairing | `https://wa.me/settings/linked_devices#` diikuti segmen ref,kunci-noise,kunci-identitas,rahasia-adv,id-platform dipisah koma | Handler pair-device klien (`src/client/client.ts`, HB-1026) | Pemindai di ponsel hanya menerima tantangan QR dalam bentuk persis ini; awalan lain membuat QR tidak dapat dipindai |
| Header `Origin` pada upgrade WebSocket | `Origin: https://web.whatsapp.com` | Factory transport bawaan klien (`src/client/client.ts`) meneruskannya ke `WsTransport`; host dapat menambah/menimpa lewat opsi `headers` | Gateway menolak upgrade WebSocket tanpa header Origin yang menyatakan asal web layanan; penolakan terjadi sebelum jabat tangan Noise sehingga koneksi tidak pernah mulai (HB-962) |
| Penanda routing | `ED` diikuti `0x00`, `0x01`, panjang 3 byte, lalu byte routing | Awalan aliran bila info routing dipakai | Format awalan routing yang diharapkan server tepi; bukan penamaan bebas |
| Nama suite Noise | `Noise_XX_25519_AESGCM_SHA256` | Inisialisasi hash jabat tangan (di-NUL-pad ke 32 byte) | Nama suite adalah masukan hash awal; satu byte berbeda menghasilkan kunci sesi yang sama sekali lain dan jabat tangan gagal |
| Issuer root sertifikat | `WhatsAppLongTerm1` | Verifikasi rantai sertifikat server | Nilai issuer pada rantai sertifikat yang diterbitkan layanan; pemeriksaan membandingkan byte-identik |
| Kunci publik root sertifikat | hex `142375574d0a587166aae71ebe516437c4a28b73e3695c6ce1f7f9545da8ee6b` | Pin verifikasi tanda tangan intermediate | Kunci pin adalah fakta kepercayaan protokol; menggantinya memutus verifikasi atau — lebih buruk — memercayai penerbit lain |
| Serial root sertifikat | `0` | Perbandingan `issuerSerial` intermediate | Nilai serial root yang diterbitkan layanan; dicocokkan byte/nilai-identik |
| Domain pengguna PN | `s.whatsapp.net` | Server bawaan JID pengguna dan turunan AD_JID domainType 0 | Domain pengalamatan layanan; pesan ke domain lain tidak terkirim |
| Domain LID | `lid` | Turunan AD_JID domainType 1 dan pengalamatan LID | Nilai server yang diturunkan protokol dari domainType |
| Domain hosted PN | `hosted` | Turunan AD_JID domainType 128 | Sama seperti di atas |
| Domain hosted LID | `hosted.lid` | Turunan AD_JID domainType 129 | Sama seperti di atas |
| Domain grup | `g.us` | JID grup | Domain pengalamatan grup layanan |
| Domain siaran | `broadcast` | JID siaran dan status | Domain pengalamatan siaran/status layanan |
| Domain newsletter | `newsletter` | JID newsletter/saluran | Domain pengalamatan newsletter layanan |
| Domain interop | `interop` | Turunan server INTEROP_JID bila server tidak terbaca | Nilai bawaan turunan yang ditetapkan format JID interop |
| Token kamus | Seluruh entri kamus satu-byte (indeks 1–235) dan 4 × 256 entri kamus dua-byte | Codec binary node | Token adalah indeks ke string protokol yang disepakati kedua ujung; mengubah satu entri mengubah arti frame di seluruh protokol. Banyak entri adalah nama tag/atribut stanza layanan |
| Nama tag dan atribut stanza | String yang tidak masuk kamus tetapi merupakan nama elemen protokol (nama node, nama atribut, nilai enum pada stanza) | Seluruh lapisan layanan | Server mengurai stanza berdasarkan nama ini; sinonim tidak dikenal |
| String user-agent / browser bawaan | Nilai generik penanda klien web: pasangan nama peramban dan sistem operasi yang menyatakan klien sebagai klien web layanan, beserta versi aplikasi web ter-pin yang menyertainya | Payload klien saat jabat tangan dan metadata koneksi | Server memvalidasi klien sebagai klien web; bentuknya adalah fakta presentasi protokol. Nilainya dicatat sebagai konstanta generik (keluarga peramban + platform), bukan nama produk pihak ketiga mana pun |
| Pengenal skema protobuf | Nama paket, pesan, dan field pada skema protobuf pesan yang dipelihara sendiri | Lapisan codec pesan | Nama field menentukan nomor field saat regenerasi skema dari observasi bundle; mengganti nama memutus proses regenerasi dan penelusuran observasi |
| Info derivasi kunci pesan bot | `Bot Message` | Info HKDF pada derivasi kunci dekripsi pesan bot terenkripsi (msmsg), `src/services/meta-ai.ts` | String info adalah masukan derivasi kunci; satu byte berbeda menghasilkan kunci yang sama sekali lain dan dekripsi gagal. Ditambahkan pada sesi Fix-All 3.0.1 (D-1457-A) |
| Info derivasi kunci mutasi app-state | `WhatsApp Mutation Keys` | Info HKDF-SHA256 pada derivasi lima kunci kerja app-state dari keyData 32 byte kunci sinkronisasi bersama (160 byte: index, enkripsi nilai, MAC nilai, MAC snapshot, MAC patch), `src/services/appstate.ts` | String info adalah masukan derivasi kunci; satu byte berbeda menghasilkan kunci kerja yang sama sekali lain dan seluruh verifikasi MAC sinkronisasi gagal. Ditambahkan pada HB-1035 addendum 14 (13 Des 2026) |
| Label derivasi kunci edit pesan | `Message Edit` | Komponen info HKDF pada derivasi kunci dekripsi add-on edit pesan terenkripsi, `src/services/message-edit.ts` | Sama seperti di atas: label adalah bagian dari info derivasi kunci dan wajib byte-identik dengan yang dipakai pengirim. Ditambahkan pada sesi Fix-All 3.0.1 (D-1475-A) |

Catatan cakupan: baris "token kamus" dan "nama tag/atribut" mencakup ribuan string individual sebagai kelas. Entri individualnya hidup di berkas data kamus dan skema; dokumen ini mengaudit kelasnya dan alasannya. Bila satu string individual dikecualikan dari kelasnya (misalnya ternyata bukan fakta wire), pengecualian itu dicatat sebagai baris tersendiri.

## 3. Yang secara eksplisit bukan fakta wire

Agar audit ini tidak menjadi celah, berikut yang **tidak** boleh dipertahankan atas nama protokol dan wajib bernama orisinal v3:

- Nama paket, nama library, dan nama modul.
- Nama fungsi, kelas, tipe, dan peristiwa publik — termasuk pola nama lama yang memuat nama pihak ketiga.
- Nama berkas dan direktori.
- String pada pesan error, log, dan dokumentasi, kecuali kutipan byte yang memang sedang dibahas sebagai data wire.
- Nilai bawaan yang bebas dipilih implementasi (batas waktu, ukuran cache, teks nama tampil bawaan yang dapat diganti pemanggil).

## 4. Inventaris lisensi dependensi v3

Keadaan pada Fase 0. Lisensi rilis v3 sendiri: AGPL-3.0 (keputusan pemilik, 27 November 2026). Dependensi wajib kompatibel dengan AGPL-3.0.

| Komponen | Peran | Lisensi | Jenis | Catatan |
|---|---|---|---|---|
| `ws` | Transport WebSocket | MIT | Runtime | Dependensi transport bawaan; lapisan transport dapat diganti, jadi ketergantungan ini tidak mengunci arsitektur |
| TypeScript | Kompiler dan bahasa | Apache-2.0 | Pengembangan saja | Tidak terdistribusi dalam artefak runtime selain hasil kompilasi |
| Paket `@types` yang dipakai (tipe Node dan tipe transport) | Definisi tipe | MIT | Pengembangan saja | Hanya tipe; tidak ada kode runtime |
| `node:crypto` dan API platform Node lain | Kriptografi (SHA-256, HKDF, AES-GCM, Ed25519, kurva 25519), zlib, jaringan | Lisensi Node.js (MIT dan komponen bawaan platform) | Bawaan platform | Bukan dependensi yang diunduh; bagian dari runtime |
| Mesin Signal di balik antarmuka penyedia sinyal (`libsignal` 6.0.0) | X3DH / ratchet ganda 1:1; kunci pengirim grup diimplementasikan di lapisan sinyal v3 di atas primitif kurva/kripto mesin yang sama (paket mesin tidak menyediakan API grup) | GPL-3.0 | Runtime, di balik antarmuka | **Terhubung (Gelombang 2).** Rute: komponen GPL-3.0 di balik antarmuka SignalProvider (`src/signal`); lisensi GPL-3.0 kompatibel dengan lisensi rilis AGPL-3.0. Semua error mesin dibungkus SignalError terstruktur sebelum keluar lapisan |

Aturan inventaris: dependensi baru apa pun — runtime atau pengembangan — ditambahkan ke tabel ini pada perubahan yang sama yang memperkenalkannya, lengkap dengan lisensi dan kompatibilitasnya terhadap AGPL-3.0. Berkas NOTICE rilis hanya mencantumkan komponen pihak ketiga yang benar-benar dipakai v3, sesuai tabel ini.

## 5. Aturan menambah entri baru ke audit ini

1. Entri baru wajib membuktikan kebutuhan byte-identik: tunjukkan observasi protokolnya (tangkapan wire, perilaku server saat nilai diubah, atau dokumen spesifikasi protokol internal yang mencatatnya). "Kelihatannya begitu di implementasi pendahulu" bukan bukti.
2. Setiap entri menyebut: bentuk persis, tempat dipakai, dan alasan protokol — mengikuti kolom Tabel Bagian 2.
3. Entri ditinjau sebagai perubahan protokol, bukan perubahan dokumentasi biasa, dan dicatat bersama vektor atau uji yang akan gagal bila string berubah.
4. Bila sebuah string terbukti bebas diganti, entri dipindahkan ke Bagian 3 dan namanya diganti orisinal pada perubahan yang sama; entri tidak dihapus senyap dari sejarah audit.
5. Audit ulang menyeluruh atas dokumen ini dilakukan setiap kali versi protokol aliran atau versi kamus berubah, dan setiap kali pin sertifikat berubah.

## Hutang verifikasi

- Nilai persis string user-agent/browser bawaan per versi aplikasi web ter-pin adalah hutang verifikasi Fase 2 terhadap bundle ter-pin; dokumen ini menetapkan kelasnya dan alasannya, bukan nilai yang berubah mengikuti versi web.
- Daftar entri kamus individual yang merupakan string protokol murni versus string yang kebetulan terdaftar di kamus adalah hutang verifikasi Fase 2 pada berkas data kamus; kelasnya sudah teraudit di dokumen ini.
- Lisensi dan rute mesin Signal adalah keputusan terbuka pemilik pada Fase 0; entri inventarisnya wajib ditutup sebelum Fase 1 menghubungkan penyedia sinyal apa pun.
