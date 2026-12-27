# Sealed-Stake Duel — Desain Kontrak (27 Des 2026)

Keputusan Beny 15:14 WIB: kontrak duel beneran dulu, UI belakangan.
Stage 0 tuntas (proof `0x6FAb0888BC5B2A956863c57CAb043D7DcFD43656`, chain 97).
Deadline Zama track 15 Jan 2027 23:59 UTC. Tema: Confidential Onchain Finance —
duel dengan wager rahasia, bukan "bank".

## Ide inti

Dua pemain mempertaruhkan stake yang sama (nominal tier publik, mis. 100 unit)
dalam token confidential ERC-7984 (di BSC testnet: cUSDCMock, dilabeli jujur;
desain token-agnostic). Transfer stake, saldo, stance 3 ronde, skor, dan payout
semuanya terenkripsi FHE. Yang dibuka ke publik hanya **hasil akhir**
(0 = seri, 1 = pemain A, 2 = pemain B) lewat satu kali public decryption.
Stance per ronde tidak pernah dibuka — lawan tidak bisa membaca habit, dan
tanpa enkripsi duel ini rusak (stance publik = selalu bisa di-counter).

Kenapa nominal stake tier publik, bukan nominal rahasia bebas: stake bebas
mengundang griefing (stake 1 unit melawan pot besar) dan kesetaraan stake
terenkripsi tidak bisa dibuktikan tanpa membuka nominal. Yang rahasia adalah
saldo pemain, apakah stake benar-benar terpenuhi, stance, skor, dan jumlah
payout yang benar-benar berpindah. Nominal tier adalah aturan meja, seperti
buy-in turnamen poker yang memang diumumkan.

## State machine per duel

```
createDuel ──> Open ──joinDuel──> Active (ronde 0..2) ──3 ronde penuh──> AwaitingSeal
   │              │                     │                                  │
   │              │ join timeout        │ stance timeout                   │ sealResult (siapa pun)
   │              v                     v                                  v
   └─cancel──> Refunded          claimTimeout ────────────────> Sealed ──finalize──> Finalized
```

- **createDuel(stakeAmount, encStake, proof, joinWindow, roundWindow)** —
  pembuat (pemain A) stake ditarik terenkripsi via operator
  (`confidentialTransferFrom`, input di-encrypt untuk `(token, duel)` —
  pelajaran Stage 0 `InvalidSigner`). Duel `Open`, deadline join dicatat.
- **joinDuel(id, encStake, proof)** — pemain B (bukan A, sebelum deadline)
  stake nominal tier yang sama ditarik terenkripsi. Duel `Active`, ronde 0,
  deadline ronde = sekarang + roundWindow.
- **submitStance(id, encStance, proof)** — hanya A/B, hanya ronde berjalan,
  sekali per ronde. Stance euint8: 0 Batu, 1 Kertas, 2 Gunting. Nilai >2
  diperlakukan tidak valid dan kalah ronde itu (dihitung terenkripsi, tidak
  revert — revert berbasis nilai terenkripsi tidak mungkin dan membocorkan).
  Flag `submittedA/B` publik (fakta sudah submit, bukan isinya).
- Begitu kedua stance ronde masuk: pemenang ronde dihitung terenkripsi
  (`FHE.eq/and/or/select`), skor euint8 kedua pemain diperbarui terenkripsi,
  ronde maju, deadline ronde direset. **Tidak ada dekripsi di tengah.**
  Setelah ronde 2 (ronde ketiga) selesai: fase `AwaitingSeal`.
- **sealResult(id)** — siapa pun boleh memanggil setelah 3 ronde penuh.
  Kontrak menghitung hasil terenkripsi dari skor, `allowThis` lalu
  `makePubliclyDecryptable` **hanya handle hasil**, dan menghitung handle
  payout terenkripsi kedua pemain (lihat di bawah). Fase `Sealed`.
- **finalizeDuel(id, clearResult, decryptionProof)** — siapa pun. Urutan
  wajib pola v0.14: cek fase `Sealed` (anti-replay, sekali pakai) →
  `FHE.checkSignatures` **sebelum** cleartext dipercaya → catat hasil →
  eksekusi payout terenkripsi yang sudah dihitung saat seal. Cleartext palsu
  revert di checkSignatures; finalize kedua revert di cek fase.
- **cancelDuel(id)** — hanya A, hanya saat `Open`: stake efektif A kembali
  terenkripsi, fase `Refunded`.
- **claimJoinTimeout(id)** — siapa pun setelah deadline join lewat dan duel
  masih `Open`: stake efektif A kembali, fase `Refunded`.
- **claimStanceTimeout(id)** — siapa pun setelah deadline ronde lewat:
  - tepat satu pemain sudah submit ronde ini → pemain itu menang duel
    (hasil di-seal seperti biasa, payout dihitung, tetap lewat
    publicDecrypt + finalize; tidak ada jalan pintas membuka stance).
  - tidak ada yang submit → seri, stake kembali masing-masing lewat jalur
    seal/finalize yang sama.

## Stake efektif & payout (semua terenkripsi)

ERC-7984 men-cap transfer diam-diam kalau saldo kurang (pindah sebagian/0,
bukan revert). Jadi kontrak tidak pernah berasumsi stake penuh:

- `effA/effB` = jumlah yang **benar-benar** berpindah (handle dari token).
- `bothFull` terenkripsi = `effA == stake && effB == stake`.
- Payout dihitung saat seal, seluruhnya dengan `FHE.select`:
  - kalau `bothFull`: pemenang menerima pot `effA+effB`, yang kalah 0;
    seri masing-masing menerima pot/2 (= stake masing-masing).
  - kalau tidak `bothFull`: masing-masing menerima kembali `eff`-nya
    (refund), apa pun hasil duelnya. Tidak ada yang bisa menang dari
    stake yang tidak pernah masuk.
- Payout dieksekusi di finalize sebagai transfer terenkripsi dari kontrak
  ke kedua pemain (yang kalah menerima transfer 0 terenkripsi — pola
  seragam, tidak membocorkan siapa menerima berapa dari bentuk transaksi).
- Karena payout sudah dihitung terenkripsi sebelum hasil dibuka, caller
  finalize tidak bisa mengubah tujuan/jumlah; cleartext hanya dicatat
  setelah verifikasi tanda tangan KMS.

## Siapa boleh apa

| Fungsi | Caller |
|---|---|
| createDuel | siapa pun (jadi pemain A), kecuali saat paused |
| joinDuel | siapa pun selain A, sebelum deadline join |
| submitStance | hanya A/B duel itu, sekali per ronde |
| sealResult / finalizeDuel / claim*Timeout | siapa pun (permissionless, hasil tidak bisa dimanipulasi caller) |
| cancelDuel | hanya A saat Open |
| setPaused / transferOwnership | hanya owner = wallet utama Beny (constructor), deployer tidak punya kuasa |

## Rahasia vs terungkap

Rahasia selamanya: stance tiap ronde, skor per ronde, saldo token pemain,
stake efektif yang benar-benar masuk, jumlah payout per pemain.
Terungkap: alamat kedua pemain, nominal tier stake, fakta submit per ronde,
deadline, dan hasil akhir (seri/A/B) setelah finalize.
Handle stance memang terlihat sebagai ciphertext di chain (itu sifat FHE),
tapi tidak pernah dibuat publicly decryptable dan ACL-nya hanya kontrak.

## Anti-replay & keamanan

- Fase `Sealed → Finalized` sekali pakai; finalize kedua revert.
- `checkSignatures` mengikat cleartext ke handle hasil duel itu; proof duel
  lain / cleartext palsu revert.
- Input terenkripsi terikat `(kontrak, pengirim)` oleh proof FHE; stance
  orang lain tidak bisa dipakai ulang.
- Operator token time-bounded dipilih pemain sendiri; kontrak hanya bisa
  menarik lewat `confidentialTransferFrom` selama operator aktif — UI nanti
  wajib menyarankan jendela operator pendek.
- Owner hanya bisa pause pembuatan duel baru + transfer ownership; owner
  tidak bisa menyentuh stake/payout duel yang berjalan.

## Batasan jujur MVP

- Nominal tier stake publik (alasan di atas).
- Token demo cUSDCMock di BSC testnet, bukan cUSDT; kontrak token-agnostic.
- Timeout memakai `block.timestamp` (cukup untuk testnet/demo).
- Belum ada fee/rake; pot penuh ke pemenang (tavern tidak mengambil apa-apa).
