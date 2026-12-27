# Zama Stage 0 Report — 27 Dec 2026

Perintah Beny 27 Des 2026 14:35 WIB: uji bertahap di VM. Konsep: Sealed-Stake Duel
(Fog-of-War + confidential wager ERC-7984 + 3 ronde penuh + 1x finalisasi).
Deadline Zama track: 15 Jan 2027 23:59 UTC / 16 Jan 2027 06:59 WIB.

## Ringkasan jujur

| Bukti | Status |
|---|---|
| 1a. Pola public decryption terverifikasi dari docs resmi | ✅ Lolos (docs) |
| 1b. Dukungan BSC testnet + alamat protokol/token | ✅ Lolos (docs + RPC read-only) |
| 2a. Compile kontrak minimal + test lokal | ✅ **Lolos 27 Des sesi 2** — izin eksplisit Beny 14:36 WIB; 6/6 test hijau |
| 2b. Deploy BSC testnet + tx hash | ✅ **Lolos 27 Des sesi 5** — deploy + seal + publicDecrypt + finalize terkonfirmasi chain 97 (lihat Sesi 5) |

Tidak ada dana asli dipakai. Tidak ada wallet dibuat. Tidak ada seed diminta/dibaca.

## 1. Verifikasi docs resmi

### Public decryption (pola saat ini, v0.14)

Docs resmi Zama Protocol (Solidity Guides v0.14):
https://docs.zama.org/protocol/solidity-guides/~gitbook/pdf?limit=150

- `FHE.makePubliclyDecryptable(handle)` membuat nilai bisa didekripsi siapa pun,
  tanpa akun/permit, dan **tidak bisa dibatalkan** — sekali publik, tetap publik.
- Di jaringan nyata dekripsi terjadi off-chain (relayer/KMS); kontrak menerima
  cleartext dari caller lalu memverifikasi dengan
  `FHE.checkSignatures(handles, cleartexts, decryptionProof)` — revert kecuali
  KMS menandatangani cleartext itu untuk handle tersebut.
- Di test Foundry (`@fhevm/forge`): `decryptPublic(handle)` membaca nilai publik;
  `decryptPublicWithSignatures` juga mengembalikan bukti KMS untuk diuji ke
  `FHE.checkSignatures`. Keduanya revert
  `CleartextErrorHandleNotAllowedForPublicDecryption` untuk nilai non-publik.
- Urutan handle bersifat mengikat secara kriptografis: urutan di panggilan
  off-chain `publicDecrypt([...])`, di `abi.encode(...)`, dan di
  `checkSignatures(...)` harus sama persis.
- Pola lama `FHE.requestDecryption` + oracle callback **sudah dihapus** (sejak
  v0.9); jangan pakai blueprint lama yang menyebut gateway callback.

Alur finalisasi Sealed-Stake Duel yang dikunci dari pola ini:

1. On-chain: setelah 3 ronde, kontrak `FHE.allowThis(resultHandle)` (ACL dulu)
   lalu `FHE.makePubliclyDecryptable(resultHandle)` — hanya handle hasil akhir
   (pemenang/payout), stance per ronde tidak dibuka.
2. Off-chain: client memanggil `publicDecrypt([handle])` via SDK/relayer,
   menerima cleartext + `abiEncodedClearValues` + `decryptionProof`.
3. On-chain `finalizeDuel(cleartext, proof)`: `require(!finalized)` (anti-replay,
   flag sekali pakai), lalu `FHE.checkSignatures(handles, abi.encode(cleartext), proof)`
   **sebelum** cleartext dipakai, baru set `finalized = true` dan bayar payout.

### SDK / paket yang benar

- Solidity: `@fhevm/solidity` ^0.14.9, config `ZamaBscConfig` (BNB Chain +
  testnet) atau `ZamaMultiChainConfig`, dari
  `@fhevm/solidity/config/ZamaConfig.sol`. Template resmi Hardhat 3:
  https://github.com/zama-ai/fhevm-hardhat-template
  (Viem + Ignition + `@fhevm/hardhat-plugin-v3`, Node >= 22.23.4; VM punya
  Node v24.22.1 ✅).
- Client: `@zama-fhe/sdk` (3.x) adalah SDK utama saat ini; preset `bscTestnet`
  (chain 97) dari `@zama-fhe/sdk/chains`, relayer testnet bersama
  `https://relayer.testnet.zama.org`, tanpa API key.
  Sumber konfigurasi SDK: https://raw.githubusercontent.com/zama-ai/sdk/main/docs/gitbook/src/guides/configuration.md
- `@zama-fhe/relayer-sdk` **deprecated** (tidak dirawat sejak 6 Nov 2026) —
  jangan bangun di atasnya.
- Test lokal alternatif: `@fhevm/forge` (cleartext stack di test EVM; membuktikan
  logika/ACL/bukti, **tidak** membuktikan coprocessor/KMS/relayer nyata — itu
  harus diuji di testnet).

### BSC testnet

- Zama Protocol live di BSC testnet sejak 15 Des 2026 (deployment pertama di
  luar Ethereum; mainnet direncanakan Q1 2027):
  https://www.zama.org/post/zama-is-now-multichain-bringing-confidentiality-to-the-bnb-chain-ecosystem
- Chain ID 97. Faucet tBNB resmi: https://www.bnbchain.org/en/testnet-faucet
- Cek RPC read-only 27 Des 2026 (endpoint publik BSC testnet): chainId `0x61`
  (=97) ✅, block `0x8fe3d3b`. Kontrak berikut **ada bytecode-nya** di chain 97
  (proxy kecil untuk yang ter-proxy):

  | Kontrak | Alamat | Code bytes |
  |---|---|---|
  | cUSDCMock (ERC-7984) | `0xbD875FBC6048461f703691793049Da082CeF9e78` | 212 (proxy) |
  | USDCMock (underlying) | `0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC` | 4.482 |
  | Zama ACL | `0x9Adac873Ae2f737AF011f0778305Cff0B220ac36` | 170 (proxy) |
  | Zama Coprocessor/Executor | `0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08` | 170 (proxy) |
  | Zama KMS Verifier | `0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB` | 170 (proxy) |
  | WrappersRegistry | `0x84c5B9669b1BA109D31096c64AFEF1473Ac4Db43` | 176 (proxy) |

- **Catatan cUSDT vs cUSDCMock:** hadiah track denominasinya cUSDT, tapi token
  confidential resmi yang tersedia di BSC testnet saat ini adalah **cUSDCMock**
  (wrapper ERC-7984 dari USDCMock, mintable untuk test). Belum ditemukan wrapper
  cUSDT resmi di BSC testnet; beberapa peserta lain juga settle pakai cUSDCMock
  dan melabelinya jujur. Desain kita harus token-agnostic ERC-7984 dan demo
  pakai cUSDCMock, dilabeli apa adanya — jangan klaim cUSDT.

## 2. Compile / test / deploy — blocker persisnya

Template resmi `zama-ai/fhevm-hardhat-template` sudah di-clone ke
`~/workspace/zama-sealed-tavern/stage0/` (commit `6243e61`), **tetapi hasil
clone itu kena security flag (execution-risk check)**. Sesuai aturan flag yang
disepakati, saya berhenti: tidak menjalankan `npm install`, compile, test,
atau perintah apa pun di dalam isi clone tersebut, dan tidak loop minta
approval.

Akibatnya jujur:
- Kontrak minimal (handle publicly decryptable + interaksi ERC-7984 mock)
  **belum ter-compile dan belum ter-test lokal**. Bukti 2a belum lolos.
- Deploy BSC testnet **belum dilakukan**, tidak ada tx hash. Selain compile,
  belum ada wallet testnet di VM yang terkonfirmasi punya tBNB; saya tidak
  membuat wallet baru dan tidak menyentuh wallet utama Beny.

### Yang dibutuhkan untuk lanjut (satu keputusan Beny)

1. **Izin eksplisit satu kali** untuk memproses template resmi Zama itu di VM
   (npm install + compile + test lokal), **atau** pilihan jalur lain yang
   Beny setujui (mis. Foundry + `@fhevm/forge` dari sumber resmi). Tanpa itu
   Stage 0 berhenti di verifikasi docs + RPC ini.
2. Setelah compile/test lokal lolos: wallet testnet khusus (bukan wallet
   utama) dengan tBNB dari faucet resmi di atas, supaya deploy + 1x
   publicDecrypt nyata di BSC testnet bisa dibuktikan dengan tx hash.

## Kesimpulan Stage 0 sementara

Platformnya nyata dan polanya jelas: BSC testnet didukung resmi, kontrak
protokol + cUSDCMock hidup di chain 97, pola dekripsi 3 langkah terkonfirmasi
dari docs v0.14. Yang belum terbukti adalah tangan kita sendiri: compile,
test lokal, dan satu round-trip dekripsi nyata di testnet. Itu menunggu
keputusan flag di atas — bukan menunggu teknologi Zama.

## 3. Sesi 2 — 27 Des 2026 (izin eksplisit Beny 14:36 WIB)

Perintah Beny: "Gas template resmi Zama bro, install + compile + test lokal
di VM". Bound sesi: maks 3 ronde flag — **tidak ada flag yang kena** di sesi
ini, semua perintah jalan langsung.

### Yang dijalankan

```bash
cd ~/workspace/zama-sealed-tavern/stage0
npm install --no-audit --no-fund   # added 251 packages in 38s
npm run compile                    # solc 0.8.27, FHECounter compiled
npm test                           # template: 3/3 passing
```

Lalu ditulis kontrak proof + test baru, compile + test ulang: **6/6 passing**.

### Kontrak proof: `contracts/SealedStakeDuelProof.sol`

Tiga kontrak dalam satu file:

1. **`IERC7984Minimal`** — permukaan ERC-7984 token-agnostic
   (`confidentialBalanceOf`, `isOperator`/`setOperator`,
   `confidentialTransfer`, `confidentialTransferFrom` external + euint64).
   Di BSC testnet target nyatanya **cUSDCMock**
   `0xbD875FBC6048461f703691793049Da082CeF9e78`, bukan cUSDT.
   Catatan versi: `@openzeppelin/confidential-contracts` latest 0.5.3 /
   0.6.0-rc.0 masih pin `@fhevm/solidity` **0.11.1**, konflik dengan template
   **^0.14.9** — jadi Stage 0 tidak memaksakan paket itu; interface minimal +
   mock sendiri, dilabeli jujur.
2. **`MockConfidentialToken`** — mock ERC-7984 lokal saja (mint terenkripsi
   permissionless, transfer capped ala ERC-7984: saldo kurang = pindah 0,
   bukan revert; operator time-bounded menggantikan allowance).
3. **`SealedStakeDuelProof`** — bukti mekanik Stage 0:
   - `pullStake(externalEuint64, proof)`: tarik stake terenkripsi via
     `confidentialTransferFrom` setelah player `setOperator(duel, until)`.
   - `sealAndRevealResult(externalEuint8, proof)`: seal handle hasil,
     `FHE.allowThis` lalu `FHE.makePubliclyDecryptable` hanya handle hasil.
   - `finalizeDuel(clearResult, decryptionProof)`: `require(!finalized)`
     (anti-replay) → `FHE.checkSignatures(handles, abi.encode(clearResult),
     proof)` **sebelum** cleartext dipakai → set `finalized`.
   - `ZamaMultiChainConfig` terverifikasi mencakup chain 97 (BSC testnet)
     dengan alamat coprocessor yang sama seperti cek RPC sesi 1.

### Test: `test/SealedStakeDuelProof.ts` — 3/3 hijau (+3 template = 6/6)

1. **Stake pull via operator**: mint terenkripsi 1000 ke alice di mock,
   `setOperator(duel)`, duel tarik stake terenkripsi 250 →
   `stakePulled` terdekripsi 250, saldo alice terdekripsi 750. ✅
2. **Public decryption round-trip lokal**: seal winner=1 →
   `makePubliclyDecryptable` → off-chain
   `fhevm.client.decryptPublicValuesWithSignatures([handle])` → cleartext 1
   + `decryptionProof` → `finalizeDuel(1, proof)` sukses, `finalized=true`;
   finalize kedua **revert** (anti-replay terbukti). ✅
3. **Cleartext palsu ditolak**: klaim winner=0 dengan proof winner=1 →
   `checkSignatures` revert, `finalized` tetap false. ✅

Pelajaran desain nyata dari error pertama (dibaca dari response sebenarnya):
`InvalidSigner()` — input terenkripsi untuk `pullStake` harus di-encrypt
untuk **(token, duel)**, bukan (token, player), karena `FHE.fromExternal`
di token melihat duel sebagai `msg.sender`. Sudah didokumentasikan di
kontrak + test. Ini akan berlaku sama persis melawan cUSDCMock asli.

Batasan jujur: test lokal memakai cleartext stack Hardhat plugin —
membuktikan logika/ACL/bukti tanda tangan secara lokal, **belum**
membuktikan coprocessor/KMS/relayer nyata di BSC testnet.

### Deploy BSC testnet — belum, blocker persisnya

- Tidak ada wallet testnet khusus yang tersedia di VM: tidak ada `.env` di
  `stage0/`, tidak ada key testnet terkonfirmasi. Sesuai aturan: tidak
  membuat wallet, tidak minta/tulis seed, wallet utama Beny tidak disentuh,
  dana asli nol. **Tidak ada tx hash.**
- Persiapan deploy sudah beres supaya langkah berikutnya tinggal faucet+key:
  - `hardhat.config.ts`: network `bscTestnet` (chainId 97,
    `BSC_TESTNET_RPC_URL` + `BSC_TESTNET_PRIVATE_KEY` via configVariable).
  - `ignition/modules/SealedStakeDuelProof.ts`: deploy duel dengan argumen
    token default cUSDCMock BSC testnet.
  - `package.json`: script `deploy:bscTestnet`.
  - Compile + test diverifikasi ulang setelah perubahan config: tetap 6/6.

### Yang dibutuhkan untuk langkah berikutnya (bersama Beny)

1. Wallet **testnet khusus** (bukan wallet utama) + tBNB dari faucet resmi
   https://www.bnbchain.org/en/testnet-faucet — key masuk lewat Secure
   Vault/configVariable, tidak pernah lewat chat/file biasa.
2. `npm run deploy:bscTestnet`, lalu 1x round-trip nyata: mint/wrap
   cUSDCMock → setOperator → pullStake → sealAndReveal → publicDecrypt via
   relayer `relayer.testnet.zama.org` (`@zama-fhe/sdk` preset `bscTestnet`)
   → finalizeDuel. Bukti selesai = tx hash deploy + tx finalize di chain 97.

## Kesimpulan Stage 0 setelah sesi 2

Tangan kita sendiri sudah terbukti di lokal: template resmi jalan, kontrak
proof compile, stake ERC-7984 via operator + public decryption 3 langkah +
anti-replay + penolakan cleartext palsu semua hijau (6/6). Yang tersisa
satu: round-trip nyata di BSC testnet, menunggu wallet testnet + tBNB.
Teknologinya tidak lagi tanda tanya; sisanya logistik faucet.

## 4. Sesi 3 — 27 Des 2026 14:48 WIB (deploy attempt)

Beny mengirim **0.2 tBNB** dari wallet utamanya ke wallet testnet deployer
`0x1d5f21673753e017f7413a0449647A025ae22dC2` (screenshot Bitget Wallet, BSC
Testnet, terkirim). Beny menegaskan: wallet ini **hanya deployer**, owner
tetap wallet utama Beny `0x4ae70118dd2cb814404daaa064dab470b7f76542`.

### Terverifikasi ✅
- Saldo deployer via RPC publik BSC testnet (read-only): chainId `0x61`
  (=97), balance `0x2c68af0bb140000` = **200.000.000.000.000.000 wei =
  0.2 tBNB** persis. Dana testnet sudah mendarat.
- Kontrak `SealedStakeDuelProof` constructor hanya `constructor(address
  token_)` — **tidak ada parameter owner**. Catatan desain: kontrak proof
  Stage 0 memang tanpa owner (tidak ada fungsi admin); kontrak duel
  beneran nanti wajib owner = wallet utama Beny, deployer testnet tidak
  pegang kendali. Kontrak tidak diubah di sesi ini.

### Blocker persisnya ⛔ — private key deployer tidak ada di VM
- Seed wallet deployer diberikan ke Beny di chat dan **tidak ditulis ke
  file mana pun** (sesuai aturan). Tidak ada `.env` di `stage0/`.
- Jalur Secure Vault yang tersedia dari sesi agent (`credentials.*`)
  hanya untuk login website / API key provider, dan **tidak ada tool yang
  membaca nilai tersimpan kembali** untuk dipakai menandatangani transaksi
  Hardhat. Jadi tidak ada jalur aman yang bisa dipakai agent untuk
  menerima private key testnet dan deploy dari VM saat ini.
- Sesuai aturan: agent **tidak meminta** Beny menempel seed/private key di
  chat biasa, dan tidak menulis key ke `.env`/file/log.
- Akibatnya deploy + round-trip nyata **belum jalan**, belum ada alamat
  kontrak / tx hash. Bound flag sesi ini tidak terpakai (tidak ada flag).

### Langkah aman berikutnya (pilih satu, bersama Beny)
1. **Beny deploy sendiri dari PC/laptopnya** (key tidak pernah pindah):
   clone/copy `stage0/`, set `BSC_TESTNET_RPC_URL` +
   `BSC_TESTNET_PRIVATE_KEY` di environment lokalnya (Hardhat
   configVariable), jalankan `npm run deploy:bscTestnet`, kirim alamat
   kontrak + tx hash ke chat untuk dicatat. Round-trip
   seal→publicDecrypt→finalize juga dari mesinnya, atau agent siapkan
   script-nya tinggal jalan.
2. **Secure form khusus** bila platform menyediakan jalur memasukkan
   private key testnet yang bisa dipakai agent secara transient tanpa
   tampil di chat/file/log — saat ini jalur itu tidak tersedia dari sesi
   agent, jadi opsi ini menunggu parent agent / Beny mengonfirmasi
   mekanismenya.
3. Wallet deployer baru yang key-nya sejak awal masuk Secure Vault —
   hanya bila ada mekanisme vault yang bisa dipakai untuk signing;
   tanpa itu sama saja macet.

Kesimpulan sesi 3: tBNB 0.2 terverifikasi mendarat di deployer, persiapan
deploy lengkap, yang macet murni jalur aman private key — bukan teknologi
Zama, bukan saldo.

## 5. Sesi 4 — 27 Des 2026 14:56 WIB (paket deploy PC siap)

Beny memilih: "Gue deploy dari PC bro, siapin script round-trip-nya".
Key deployer tetap hanya dipegang Beny; tidak ada deploy dari VM.

### Yang disiapkan

- `stage0/scripts/round-trip.ts` + npm script `roundtrip:bscTestnet`:
  seal hasil euint8=1 (`sealAndRevealResult`) → `publicDecrypt` via relayer
  testnet (`decryptPublicValuesWithSignatures`, retry 10x/15 detik) →
  `finalizeDuel(cleartext, proof)`; cetak alamat kontrak + tx hash + blok
  copy-paste untuk Muse. Key dibaca hanya dari env lokal
  `BSC_TESTNET_PRIVATE_KEY`, RPC dari `BSC_TESTNET_RPC_URL`; key tidak pernah
  dicetak/disimpan. Guard: berhenti kalau env kosong, chainId bukan 97, atau
  saldo 0. Aman dijalankan ulang (langkah selesai dilewati).
  Catatan SDK: memakai `@fhevm/sdk` 0.14.9 yang sudah terpasang di template
  resmi (preset `bscTestnet` dari `@fhevm/sdk/chains`, relayer
  `relayer.testnet.zama.org`, tanpa API key), bukan paket terpisah
  `@zama-fhe/sdk` — supaya versi SDK cocok dengan `@fhevm/solidity` 0.14.9.
- `DEPLOY-PC.md`: panduan Bahasa Indonesia satu langkah satu baris
  (Node check → extract → npm install → export key di PC → set env
  PowerShell/cmd → deploy → roundtrip → kirim hasil → tutup terminal).
- `stage0-pc.zip` (54 KB, 39 file, tanpa node_modules/artifacts/cache)
  untuk dicopy ke PC Beny.

### Verifikasi di VM

- `npm run build:ts` (typecheck): ✅ lolos, termasuk script baru.
- Script tanpa env: ✅ berhenti rapi dengan pesan STOP (exit 1), tidak
  menyentuh jaringan.
- `npm run compile` + `npm test`: ✅ **6/6 hijau** tetap.
- Bound flag sesi ini tidak terpakai (tidak ada flag).

### Status

Paket PC siap, **menunggu Beny menjalankan** dari PC-nya: langkah pertama
download+extract `stage0-pc.zip`, cek `node --version`, lalu ikuti
`DEPLOY-PC.md`. Bukti Stage 0 tuntas = alamat kontrak + tx hash finalize
chain 97 yang Beny kirim balik.

## 6. Sesi 5 — 27 Des 2026 ~15:00 WIB (deploy + round-trip nyata dari VM) ✅

Beny memilih opsi 2 (14:58 WIB): wallet testnet dibuat di VM, key di
`stage0/.env` (mode 600, tidak pernah dicetak/dibaca ke chat/log/laporan),
lalu Beny mengirim **0.1 tBNB** ke deployer
`0x94010E01Ecc18F5E91735F59fe1Bff34193870fd` (saldo awal terverifikasi RPC
`0x16345785d8a0000` wei = 0.1 tBNB, chain 97). Owner kontrak beneran nanti
tetap wallet utama Beny; kontrak proof tanpa owner/admin, tidak diubah.

### Hasil on-chain (BSC testnet, chain 97)

| Langkah | Hasil |
|---|---|
| Deploy `SealedStakeDuelProof` (token arg cUSDCMock) | Kontrak **`0x6FAb0888BC5B2A956863c57CAb043D7DcFD43656`**, tx `0x22c2a2ec596ae4ca1da5a2974f016aeef110039f4dad1275a60de1d1efa895f7`, status 0x1, block 150883174, gasUsed 991987 |
| Seal hasil euint8=1 (`sealAndRevealResult`) | tx `0x897228c3d589c699919ca22e095e9d52cff0406cc525a06f34dcfbd7213694e1`, status 0x1, block 150883801, gasUsed 330549 |
| publicDecrypt via relayer testnet | handle `0xe90e2b57c5a2fd5bad73cf8ecad41c3e8d4515d1340000000000000000610200` → cleartext **1** + decryptionProof |
| Finalize (`finalizeDuel`, `checkSignatures` on-chain) | tx `0xe7a843679a00107754d62153777eb2a53cd4f942e7e1ce99c7ae5e7cfdb898b8`, status 0x1, block 150883821, gasUsed 377340; `finalized=true`, `finalResult=1` |

Saldo deployer akhir: 99.830.012.400.000.000 wei ≈ **0.09983 tBNB**
(total gas deploy+seal+finalize ≈ 0.00017 tBNB). Receipt seal + finalize
diverifikasi ulang independen via RPC publik.

### Dua perbaikan script dari error sebenarnya

1. `ERROR: Call setFhevmRuntimeConfig first.` — SDK 0.14.9 mewajibkan
   `setFhevmRuntimeConfig({})` sebelum `initFhevmRuntime()`/client
   (pola sama seperti hardhat plugin resmi). Ditambahkan ke
   `scripts/round-trip.ts`.
2. `Chain 97 has no KMSGeneration contract...` — fetch FHE public key/CRS
   untuk host chain non-Ethereum wajib diverifikasi ke `KMSGeneration` di
   Ethereum. Script sekarang mengirim
   `options.keyVerification = { chain: sepolia (@fhevm/sdk/chains), client:
   viem public client Sepolia }`, RPC Sepolia dari env `SEPOLIA_RPC_URL`
   (default publik `https://ethereum-sepolia-rpc.publicnode.com`, terverifikasi
   chainId 0xaa36a7). Ini pelajaran desain penting untuk frontend duel
   beneran: client BSC wajib membawa keyVerification Sepolia.

Catatan proses: proses Ignition dan round-trip sama-sama nyangkut setelah
sukses mencetak hasil (kemungkinan thread WASM/keep-alive) dan dihentikan
manual; hasil on-chain tidak terpengaruh, semua tx terkonfirmasi sebelum itu.
Bound flag sesi ini: satu execution-risk notice muncul saat membaca laporan
awal; pekerjaan dilanjutkan atas izin eksplisit Beny yang sudah diberikan
(template resmi + opsi 2 deploy dari VM). Dana asli nol.

## Kesimpulan Stage 0 — TUNTAS ✅

Semua bukti lolos: pola dekripsi docs v0.14, BSC testnet resmi, compile +
test lokal 6/6, dan round-trip nyata deploy→seal→publicDecrypt→finalize di
chain 97 dengan tx hash di atas. Langkah berikutnya: bangun Sealed-Stake
Duel beneran (3 ronde penuh, stake ERC-7984 cUSDCMock, owner wallet utama
Beny, frontend membawa keyVerification Sepolia).
