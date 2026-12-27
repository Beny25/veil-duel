/**
 * Stage 0 round-trip nyata di BSC testnet (chain 97):
 *   seal hasil (terenkripsi) -> publicDecrypt via relayer Zama
 *   -> finalizeDuel(cleartext, proof) diverifikasi FHE.checkSignatures on-chain.
 *
 * Jalankan SETELAH deploy:  npm run deploy:bscTestnet
 * Lalu:                     npm run roundtrip:bscTestnet
 *
 * Environment yang dibaca (dari mesin lokal Beny saja):
 *   BSC_TESTNET_RPC_URL      URL RPC BSC testnet
 *   BSC_TESTNET_PRIVATE_KEY  private key wallet TESTNET deployer
 *   DUEL_ADDRESS             (opsional) alamat kontrak; kalau kosong,
 *                            dibaca dari ignition/deployments/
 *
 * Private key TIDAK pernah dicetak, disimpan, atau dikirim ke mana pun
 * oleh script ini. Script ini hanya mencetak alamat kontrak + tx hash.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { bscTestnet, sepolia as fhevmSepolia } from '@fhevm/sdk/chains';
import { createFhevmClient, initFhevmRuntime, setFhevmRuntimeConfig } from '@fhevm/sdk/viem';
import { createPublicClient, createWalletClient, http, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet as viemBscTestnet, sepolia as viemSepolia } from 'viem/chains';

const duelAbi = [
  { type: 'function', name: 'revealed', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'finalized', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'finalResult', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
  { type: 'function', name: 'resultHandle', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }] },
  {
    type: 'function',
    name: 'sealAndRevealResult',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'encryptedResult', type: 'bytes32' },
      { name: 'inputProof', type: 'bytes' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'finalizeDuel',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'clearResult', type: 'uint8' },
      { name: 'decryptionProof', type: 'bytes' },
    ],
    outputs: [],
  },
] as const;

function fail(message: string): never {
  console.error(`\nSTOP: ${message}`);
  process.exit(1);
}

function duelAddressFromIgnition(): Address | undefined {
  const file = join(
    process.cwd(),
    'ignition',
    'deployments',
    'chain-97',
    'deployed_addresses.json',
  );
  if (!existsSync(file)) return undefined;
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
  const entry = Object.entries(parsed).find(([key]) => key.endsWith('#SealedStakeDuelProof'));
  return entry?.[1] as Address | undefined;
}

async function main(): Promise<void> {
  const rpcUrl = process.env.BSC_TESTNET_RPC_URL;
  const rawKey = process.env.BSC_TESTNET_PRIVATE_KEY;
  if (!rpcUrl) fail('BSC_TESTNET_RPC_URL belum diset. Lihat DEPLOY-PC.md langkah 5.');
  if (!rawKey) fail('BSC_TESTNET_PRIVATE_KEY belum diset. Lihat DEPLOY-PC.md langkah 5.');

  const duelAddress = (process.env.DUEL_ADDRESS as Address | undefined) ?? duelAddressFromIgnition();
  if (!duelAddress) {
    fail('Alamat kontrak tidak ketemu. Deploy dulu (npm run deploy:bscTestnet) atau set DUEL_ADDRESS.');
  }

  const account = privateKeyToAccount((rawKey.startsWith('0x') ? rawKey : `0x${rawKey}`) as Hex);
  const publicClient = createPublicClient({ chain: viemBscTestnet, transport: http(rpcUrl) });
  const walletClient = createWalletClient({ account, chain: viemBscTestnet, transport: http(rpcUrl) });

  const chainId = await publicClient.getChainId();
  if (chainId !== 97) fail(`RPC ini chainId ${chainId}, bukan BSC testnet (97). Berhenti demi keamanan.`);

  const balance = await publicClient.getBalance({ address: account.address });
  console.log(`Deployer : ${account.address}`);
  console.log(`Kontrak  : ${duelAddress}`);
  console.log(`Saldo    : ${balance} wei tBNB (chain 97)`);
  if (balance === 0n) fail('Saldo tBNB deployer 0. Isi dulu dari faucet resmi.');

  const read = <T>(functionName: 'revealed' | 'finalized' | 'finalResult' | 'resultHandle') =>
    publicClient.readContract({ address: duelAddress, abi: duelAbi, functionName }) as Promise<T>;

  if (await read<boolean>('finalized')) {
    console.log(`Sudah finalized sebelumnya. finalResult = ${await read<number>('finalResult')}`);
    console.log('Tidak ada yang perlu dijalankan lagi. Kirim alamat kontrak ini ke Muse.');
    return;
  }

  setFhevmRuntimeConfig({});
  await initFhevmRuntime();
  // Chain 97 tidak punya KMSGeneration; SDK mewajibkan verifikasi FHE public
  // key/CRS terhadap kontrak KMSGeneration di Ethereum (Sepolia untuk testnet).
  const sepoliaClient = createPublicClient({
    chain: viemSepolia,
    transport: http(process.env.SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com'),
  });
  const fhevm = createFhevmClient({
    publicClient,
    chain: bscTestnet,
    options: { keyVerification: { chain: fhevmSepolia, client: sepoliaClient } },
  });

  // Langkah 1: seal hasil terenkripsi (winner code 1), handle hasil jadi publik.
  if (!(await read<boolean>('revealed'))) {
    console.log('\n[1/3] Encrypt hasil (euint8 = 1) + sealAndRevealResult ...');
    const enc = await fhevm.encryptValue({
      value: { type: 'euint8', value: 1 },
      contractAddress: duelAddress,
      userAddress: account.address,
    });
    const sealTx = await walletClient.writeContract({
      address: duelAddress,
      abi: duelAbi,
      functionName: 'sealAndRevealResult',
      args: [enc.encryptedValue as Hex, enc.inputProof],
    });
    console.log(`      tx seal: ${sealTx}`);
    const receipt = await publicClient.waitForTransactionReceipt({ hash: sealTx });
    if (receipt.status !== 'success') fail(`Tx seal gagal di chain: ${sealTx}`);
    console.log('      seal terkonfirmasi.');
  } else {
    console.log('\n[1/3] Hasil sudah ter-seal sebelumnya, lanjut ke dekripsi.');
  }

  // Langkah 2: publicDecrypt off-chain via relayer testnet Zama (tanpa API key).
  const handle = await read<Hex>('resultHandle');
  console.log(`\n[2/3] publicDecrypt handle ${handle} via relayer ...`);
  let clearResult: number | undefined;
  let decryptionProof: Hex | undefined;
  for (let attempt = 1; attempt <= 10; attempt++) {
    try {
      const res = await fhevm.decryptPublicValuesWithSignatures({ encryptedValues: [handle] });
      clearResult = Number(res.clearValues[0].value as bigint);
      decryptionProof = res.checkSignaturesArgs.decryptionProof;
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`      percobaan ${attempt}/10 belum bisa: ${msg}`);
      if (attempt === 10) fail('publicDecrypt gagal 10x. Cek koneksi, lalu jalankan script ini lagi (aman diulang).');
      await new Promise((resolve) => setTimeout(resolve, 15_000));
    }
  }
  console.log(`      cleartext hasil = ${clearResult}`);

  // Langkah 3: finalize on-chain; kontrak verifikasi tanda tangan KMS.
  console.log('\n[3/3] finalizeDuel(cleartext, proof) ...');
  const finalizeTx = await walletClient.writeContract({
    address: duelAddress,
    abi: duelAbi,
    functionName: 'finalizeDuel',
    args: [clearResult as number, decryptionProof as Hex],
  });
  console.log(`      tx finalize: ${finalizeTx}`);
  const receipt = await publicClient.waitForTransactionReceipt({ hash: finalizeTx });
  if (receipt.status !== 'success') fail(`Tx finalize gagal di chain: ${finalizeTx}`);

  console.log('\n=== ROUND-TRIP SELESAI, COPY BLOK INI KE MUSE ===');
  console.log(`Kontrak duel : ${duelAddress}`);
  console.log(`Tx finalize  : ${finalizeTx}`);
  console.log(`finalized    : ${await read<boolean>('finalized')}`);
  console.log(`finalResult  : ${await read<number>('finalResult')}`);
  console.log('=================================================');
}

main().catch((err: unknown) => {
  console.error('\nERROR:', err instanceof Error ? err.message : err);
  console.error('Script aman dijalankan ulang; langkah yang sudah beres akan dilewati.');
  process.exit(1);
});
