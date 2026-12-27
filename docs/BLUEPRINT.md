# Sealed Tavern — Blueprint

**Event:** BNB Chain Privacy Hackathon, Zama track (Zama Developer Program Season 6)
**Deadline:** 16 Jan 2027 06:59 WIB (15 Jan 2027 23:59 UTC)
**Prize:** 10,000 cUSDT / 5 winners (3,500 / 2,500 / 2,000 / 1,000 / 1,000)
**Chain:** BNB Smart Chain testnet (chain ID 97), tBNB faucet gratis
**Status:** blueprint, belum ada kode. Audit dulu sebelum bangun.

## Konsep satu kalimat

Lelang tawaran tertutup di tavern: setiap tawaran terenkripsi dengan Zama FHE, kontrak menentukan pemenang tanpa membuka tawaran yang kalah, hanya pemenang dan harga akhir yang dibuka saat lelang selesai.

## Kenapa kerahasiaan wajib (syarat juri Zama)

Kalau tawaran publik, lelang tertutup rusak: peserta saling intip, sniping, dan harga tidak jujur. Produk ini berhenti berfungsi tanpa enkripsi — bukan fitur tempelan.

## Alur pengguna

1. **Penjual** membuat lelang: nama barang, gambar, harga awal minimum (publik), durasi.
2. **Penawar** menghubungkan wallet, memasukkan jumlah tawaran. Jumlah dienkripsi di browser sebelum dikirim; yang terlihat di chain hanya ciphertext.
3. Selama lelang berjalan, halaman hanya menampilkan jumlah penawar dan sisa waktu — bukan nominal siapa pun.
4. **Lelang ditutup** (waktu habis atau penjual menutup). Kontrak membandingkan tawaran terenkripsi dan menandai pemenang.
5. **Reveal:** hanya tawaran pemenang yang didekripsi dan dipublikasikan. Tawaran kalah tetap rahasia selamanya.
6. Pemenang membayar harga kemenangannya (testnet, token uji); penjual menerima.

## Arsitektur

### Smart contract (Solidity + Zama FHEVM)
- `createAuction(itemName, imageURI, minPrice, duration)`
- `placeBid(auctionId, encryptedAmount, inputProof)` — simpan `euint64`, perbarui highest bid terenkripsi dengan `FHE.gt` + `FHE.select`, tanpa dekripsi.
- `closeAuction(auctionId)` — setelah deadline; tandai pemenang, minta dekripsi hanya untuk highest bid (async decryption / gateway callback sesuai pola Zama di BSC testnet — verifikasi dari docs resmi saat Stage 0).
- `claim / settle` — pemenang bayar, penjual terima; penawar kalah tidak perlu refund karena dana tidak dikunci di muka (model bayar-setelah-menang untuk MVP testnet; catat sebagai keterbatasan jujur di README).
- Events publik: AuctionCreated, BidPlaced (tanpa nominal), AuctionClosed, WinnerRevealed.

### Frontend (web app, premium tavern UI)
- Halaman daftar lelang (kartu barang, sisa waktu, jumlah penawar).
- Halaman detail lelang: form tawaran dengan enkripsi client-side (Zama relayer SDK), status "tawaranmu tersegel".
- Halaman buat lelang.
- Panel hasil: pemenang + harga akhir setelah reveal; tawaran lain ditampilkan sebagai amplop tersegel.
- Identitas footer seperti biasa (GitHub + X).

### Yang TIDAK dibangun (scope MVP)
- Escrow dana penawar, anti-griefing deposit, NFT transfer barang, multi-item batch, mainnet. Semua dicatat sebagai roadmap, bukan diklaim sudah ada.

## Stage plan (gate di tiap tahap)

- **Stage 0 — Bukti platform:** baca docs Zama resmi untuk BSC testnet, deploy kontrak contoh terkecil (simpan euint, bandingkan, dekripsi), buktikan di testnet. Gate: tx hash + hasil dekripsi benar. Kalau FHE di BSC testnet ternyata tidak jalan, berhenti dan lapor — jangan bangun di atas asumsi.
- **Stage 1 — Kontrak lelang:** implementasi + test lokal (mock FHE), lalu deploy testnet. Gate: diff + hasil test ditunjukkan ke Beny.
- **Stage 2 — Frontend:** UI premium + enkripsi client-side + wallet connect. Gate: demo lokal, Beny coba sendiri.
- **Stage 3 — Deploy demo publik:** hosting statis, kontrak testnet final, seed 2–3 lelang contoh. Gate: link demo jalan dari HP Beny.
- **Stage 4 — Submission pack:** README + dokumentasi, video 3 menit (narator thriller + musik seperti BiFu), thread X, form HackQuest. Gate: checklist submission lengkap sebelum 15 Jan 2027.

## Jadwal kasar

- 25–28 Des: Stage 0–1 (santai, Natal dulu)
- 29 Des–4 Jan: Stage 2
- 5–8 Jan: Stage 3 + polish
- 9–12 Jan: Stage 4 (video + thread + form)
- 13–15 Jan: buffer, jangan mepet deadline 16 Jan 06:59 WIB

## Risiko & mitigasi

- **FHE di BSC testnet belum terverifikasi langsung** → Stage 0 membuktikan sebelum komitmen.
- **Dekripsi async** bisa lambat/berbeda pola → ikuti pola resmi docs, tampilkan status "menunggu reveal" di UI.
- **tBNB faucet** mungkin minta cek saldo mainnet kecil → fallback bot Discord/Telegram resmi.
- **Juri menilai kerahasiaan esensial** → narasi submission menekankan: tanpa enkripsi, produk rusak.

## Checklist submission (dari aturan resmi)

- [ ] Aplikasi berfungsi di BSC testnet dengan Zama Protocol
- [ ] Kode kontrak + frontend (repo publik)
- [ ] Demo website hidup
- [ ] Dokumentasi
- [ ] Video 3 menit
- [ ] Thread/artikel X

## Catatan Fog-of-War Duel (alternatif utama, 24 Des 2026)

- Stance ronde 1-2 tetap terenkripsi (euint8) sampai match selesai; yang dibuka hanya hasil menang/kalah per ronde, agar lawan tidak membaca habit di tengah jalan.
- Tie & counter logic (Rock-Paper-Scissors stance + bonus terenkripsi) dikunci di test lokal sejak awal.
- Fallback Blind Split (equal share + threshold check) hanya jika async decrypt per ronde di BSC testnet membuat UX tersendat.
- Target sukses Stage 0: 1 tx hash kontrak minimal di BSC testnet + bukti 1 kali dekripsi/resolve jalan.
