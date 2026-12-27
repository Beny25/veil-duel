# Sealed-Stake Duel — Laporan Kontrak (27 Des 2026)

Keputusan Beny 15:14 WIB: kontrak duel beneran dulu, UI belakangan.
Desain lengkap: `DUEL-DESIGN.md`. Stage 0: `STAGE0-REPORT.md`.
Deadline Zama track 15 Jan 2027 23:59 UTC / 16 Jan 06:59 WIB.

## Ringkasan jujur

| Item | Status |
|---|---|
| Desain state machine + payout/refund/timeout | ✅ `DUEL-DESIGN.md` |
| Kontrak `SealedStakeDuel.sol` | ✅ compile bersih, di proyek yang sama `stage0/contracts/` |
| Test lokal | ✅ **13/13 hijau** (7 duel baru + 3 proof Stage 0 + 3 template) |
| Deploy BSC testnet (chain 97) | ✅ kontrak `0x39472d920cf991358c2cdde02785286161a6f4d4` |
| Duel nyata end-to-end cUSDCMock | ✅ **2 duel tuntas** (id 0 dan id 1 vs Tester), finalize terkonfirmasi |
| UI | ⏳ belum, sesuai urutan Beny |

Dana asli nol. Key deployer/Tester tidak pernah dibaca/dicetak/disalin;
script hanya membaca dari environment `.env`.

## Desain ringkas

- Dua pemain stake tier publik yang sama (demo 1 cUSDCMock) dalam token
  confidential ERC-7984; transfer/saldo/stance/skor/payout terenkripsi.
  Nominal tier publik disengaja (anti-griefing stake receh; kesetaraan stake
  terenkripsi tidak bisa dibuktikan tanpa membuka nominal) — yang rahasia
  adalah saldo, stake efektif yang benar-benar masuk, stance, skor, payout.
- 3 ronde penuh stance euint8 (0 Batu, 1 Kertas, 2 Gunting; >2 kalah ronde,
  dihitung terenkripsi). Skor terenkripsi, tidak ada dekripsi di tengah.
- `sealResult` permissionless: hanya handle hasil akhir (0 seri/1 A/2 B)
  dibuat publicly decryptable; handle payout terenkripsi dihitung dan
  dikunci saat seal, sebelum hasil dibuka.
- `finalizeDuel` pola v0.14: cek fase (anti-replay sekali pakai) →
  `FHE.checkSignatures` sebelum cleartext dipercaya → payout terenkripsi ke
  kedua pemain (kalah menerima 0 terenkripsi, bentuk transaksi seragam).
- Stake efektif dilacak dari jumlah yang benar-benar berpindah (ERC-7984
  men-cap diam-diam saat saldo kurang): kalau salah satu sisi kurang dari
  tier, kedua stake efektif di-refund apa pun hasilnya.
- Exit: cancel oleh pembuat saat Open, claimJoinTimeout permissionless,
  claimStanceTimeout (yang submit menang / tidak ada yang submit = seri)
  tetap lewat seal → publicDecrypt → finalize, stance tidak pernah dibuka.
- Owner = wallet utama Beny via constructor (hanya pause duel baru +
  transfer ownership; tidak bisa menyentuh stake/payout). Deployer tidak
  pegang kendali. Token via constructor, token-agnostic ERC-7984; demo
  BSC testnet memakai cUSDCMock, dilabeli jujur, bukan cUSDT.

## Test lokal — 13/13 hijau

`stage0/test/SealedStakeDuel.ts` (7 test baru, assertion tidak dilemahkan):

1. Duel penuh 3 ronde A menang 2-1: stake terpotong 1000→900, payout pot
   terenkripsi pemenang 1100 / kalah 900, stance handle ditolak
   publicDecrypt di tengah duel, finalize kedua revert (anti-replay).
2. Seri 1-1: cleartext palsu (klaim A menang) ditolak checkSignatures,
   finalize benar me-refund kedua stake (1000/1000).
3. Stake kurang (saldo B 50 < tier 100, transfer ter-cap 0): A sapu 3-0
   tapi tidak ada pot, stake efektif kembali (A 1000, B 50).
4. Stance invalid 7 kalah ronde secara terenkripsi.
5. Join timeout (permissionless) + cancel pembuat me-refund stake.
6. Stance timeout: yang submit menang lewat seal/finalize, pot dibayar.
7. Owner bukan deployer: deployer ditolak setPaused, owner pause memblokir
   createDuel.

## Deploy + duel nyata BSC testnet (chain 97)

- Kontrak: **`0x39472d920cf991358c2cdde02785286161a6f4d4`**
  (token cUSDCMock `0xbD875FBC6048461f703691793049Da082CeF9e78`,
  owner terverifikasi on-chain `0x4AE70118DD2cB814404DaAA064daB470B7F76542`,
  paused=false, duelCount=2)
- Tx deploy: `0x8c809d1a07db95d60f76afaec521d8728840b031f3b0d176b4c91781b301f498`
  (gasUsed 4.288.292)
- Deployer/pemain A: `0x94010E01Ecc18F5E91735F59fe1Bff34193870fd`

### Duel id 0 — A vs wallet test segar VM `0x5765c87e8A2e25fc3c0440B73983a3FaC4F45924`

Stake 1 cUSDCMock/orang (mint USDCMock → approve → wrap → setOperator).
Ronde: Batu>Gunting (A), Batu<Kertas (B), Kertas>Batu (A) → A menang 2-1.

| Langkah | Tx |
|---|---|
| createDuel | `0x1d46e93e35f84e960c9dadc00b8b7bfeb51326c5a1ea01006601732b723682ed` |
| joinDuel | `0x05aa813c4a7dcba76f0a6fa8e7fcc8492094a7a00ea98f530c1f78dbd468690f` |
| stance A/B ronde 0 | `0x4484f8dff2673ddc009f245654cfac5524fe46e8a2cf8d6ea2fbdeb31a004b1d` / `0x5cf8b565831a5f85075fc803eb08db2cebdb9aa002054c9f8166717176880335` |
| stance A/B ronde 1 | `0xc0dab5f328b4b46df2a3248e2f921cd8475e2e2eca1a41a5ae16b7e82f546748` / `0xc89ce8e21545e9cb255d569ad9963029f4375f9611887b6dc8a70a84671ec024` |
| stance A/B ronde 2 | `0x7f92a2b66408a0b1a20e9be96470e4312cbe5b52aad1755cbe9907d2a001c307` / `0x6f0fd3a2efdaa2dbdf5b3fa039b1c77916a13d109abbc6b63db4ab8232ac5b63` |
| sealResult | `0xb0a257a866a1dc6403ddaadc704bda23de8b0627f31e3249f38abee23a38953a` |
| finalizeDuel | `0x7d02e907c0d2d455914cfd4cec8abfa4e9ddf615c23266ffd604abdbbb753b56` |

publicDecrypt via relayer: hasil 1. `getDuel`: phase=4 (Finalized),
finalResult=1. Payout pot terenkripsi dieksekusi di finalize.

### Duel id 1 — A vs Tester `0xB7b395256A6d0f8B0Cb2E5388d862a59a2D9146C`

Update Beny: pemain kedua memakai wallet "Tester" (didanai Beny 0.05 tBNB,
key di `.env` sebagai `TESTER_PRIVATE_KEY`, hanya dibaca script dari env).
Stance sama seperti duel id 0 → A menang 2-1.

| Langkah | Tx |
|---|---|
| createDuel | `0x8a673fd49da61d91d7792a4aa744e25f5ebed8e633883997f6f7492a06554a24` |
| joinDuel (Tester) | `0xdaa3e9a7cef5f232ed9c4403312d4ec79e0d6ae1697dbd2d547350dcac07c7e5` |
| stance A/B ronde 0 | `0x7fd2459f4346899ce148b60c308f926d7131977aef9b288b0140c4b818759834` / `0xd8db0a90a20683bca6105cec85583834a4146a9c6e8e244ad5ff85fc40b60ad5` |
| stance A/B ronde 1 | `0x9ebba0cef9a0a23d03550891f9196b0bf810a6cb60dcf578cbd9d5ed2e4891ea` / `0xe585ea07a3d42e29c89c3bb16795aecabd9937d135d223fcca6aa64a637d58d7` |
| stance A/B ronde 2 | `0x0d9a9e5784cb17018a828fb1f26633cbc02025d7c9d623fb7a461ae6e66208f4` / `0x2738eb71a1833359b41d305041272221ad1ad38cc614846a9d6d08993bfd4b32` |
| sealResult | `0xea32758d76e8a6ea8cd035fb24b78005b35abf4798ef0d5c42904c63c662dae0` |
| finalizeDuel | `0x3e2886d93213c979bb03fb5411ca525a61dc01d896684f42d2b5820afb731853` |

publicDecrypt: hasil 1. `getDuel`: playerB=Tester, phase=4, finalResult=1.

### Saldo tBNB akhir (terverifikasi RPC)

- Deployer A: 78.572.686.200.000.000 wei ≈ **0,07857 tBNB**
  (awal sesi ≈0,09983; termasuk deploy 4,29M gas, fund pemain B duel id 0
  0,01 tBNB, dan gas dua duel penuh)
- Tester: 49.586.238.900.000.000 wei ≈ **0,04959 tBNB** (dari 0,05 Beny)
- Wallet B duel id 0: ≈0,00959 tBNB (key di `stage0/.env.playerb` mode 600)

## Pelajaran nyata sesi ini

1. **Akun mnemonic Hardhat publik tidak bisa dipakai di BSC testnet**:
   akun #1 `0x7099...79C8` terdelegasi EIP-7702 (`0xef0100...`), nonce 4515,
   fund 0,01 tBNB langsung disapu bot (saldo kembali 0). Duel id 0 memakai
   wallet testnet segar VM, duel id 1 memakai Tester sesuai update Beny.
   Tx fund yang hangus: `0xd5e8d93f1a2f3c27b9d0f011074825beb90b78c4820d205da305ab14846cfe6b`.
2. cUSDCMock nyata bekerja persis seperti mock lokal: `mint` USDCMock →
   `approve` → `wrap(to, amount)` → `setOperator` → stake pull terenkripsi
   terikat (token, duel) lolos, payout `confidentialTransferFrom` handle
   euint64 dari kontrak lolos di finalize.
3. Encrypt input via relayer lambat (~20-40 detik per stance dari VM);
   UI nanti wajib menampilkan status menunggu yang jujur, bukan spinner
   tanpa keterangan.
4. Gas per duel penuh ≈ 5,5-6M gas total kedua pemain di harga 0,1 gwei
   (≈0,0006 tBNB) — murah di testnet, tapi stance ronde kedua pemain yang
   menyelesaikan ronde menanggung gas resolve (~1M), yang pertama ~0,29M.
   Catat untuk UX/keadilan demo.

## Langkah berikutnya

1. UI demo (tavern premium): connect wallet, mint/wrap cUSDCMock helper,
   setOperator jendela pendek, create/join, stance picker terenkripsi,
   status ronde tanpa membuka skor, seal → publicDecrypt → finalize,
   keyVerification Sepolia di client BSC (pelajaran Stage 0).
2. README/docs + repo publik, video 3 menit, thread X (checklist submission).
3. Opsional sebelum submission: verifikasi kontrak di explorer BSC testnet.
