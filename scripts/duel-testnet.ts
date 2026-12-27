/**
 * Sealed-Stake Duel nyata di BSC testnet (chain 97):
 * deploy SealedStakeDuel (token cUSDCMock, owner wallet utama Beny),
 * dua akun testnet mint USDCMock -> wrap cUSDCMock -> setOperator ->
 * create/join stake terenkripsi -> 3 ronde stance terenkripsi ->
 * sealResult -> publicDecrypt via relayer -> finalizeDuel.
 *
 * Jalankan: node --env-file=.env scripts/duel-testnet.ts
 * Key deployer dibaca dari env BSC_TESTNET_PRIVATE_KEY, tidak pernah dicetak.
 * Pemain B diturunkan dari mnemonic Hardhat lokal (khusus testnet, tanpa
 * dana asli) dan didanai tBNB gas kecil dari deployer bila perlu.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { bscTestnet, sepolia as fhevmSepolia } from '@fhevm/sdk/chains';
import { createFhevmClient, initFhevmRuntime, setFhevmRuntimeConfig } from '@fhevm/sdk/viem';
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet as viemBscTestnet, sepolia as viemSepolia } from 'viem/chains';

const C_USDC_MOCK = '0xbD875FBC6048461f703691793049Da082CeF9e78' as Address;
const USDC_MOCK = '0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC' as Address;
const OWNER = '0x4ae70118dd2cb814404daaa064dab470b7f76542' as Address;
const STAKE = 1_000_000n; // 1 cUSDCMock (6 decimals), tier publik
const WRAP_AMOUNT = 10_000_000n; // 10 USDCMock per pemain

const erc20Abi = parseAbi([
  'function mint(address to, uint256 amount)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
]);
const wrapperAbi = parseAbi([
  'function wrap(address to, uint256 amount) returns (bytes32)',
  'function setOperator(address operator, uint48 until)',
  'function isOperator(address holder, address spender) view returns (bool)',
]);

function fail(message: string): never {
  console.error(`\nSTOP: ${message}`);
  process.exit(1);
}

async function main(): Promise<void> {
  const rpcUrl = process.env.BSC_TESTNET_RPC_URL ?? 'https://data-seed-prebsc-1-s1.binance.org:8545';
  const rawKey = process.env.BSC_TESTNET_PRIVATE_KEY;
  if (!rawKey) fail('BSC_TESTNET_PRIVATE_KEY belum diset (node --env-file=.env).');

  const accountA = privateKeyToAccount((rawKey.startsWith('0x') ? rawKey : `0x${rawKey}`) as Hex);
  // Pemain kedua: wallet "Tester" Beny, key dari env TESTER_PRIVATE_KEY
  // (.env), tidak pernah dicetak/disalin. Mnemonic Hardhat publik tidak
  // dipakai: akunnya terdelegasi EIP-7702 di BSC testnet, saldo disapu bot
  // (terverifikasi 27 Des).
  const testerKey = process.env.TESTER_PRIVATE_KEY;
  if (!testerKey) fail('TESTER_PRIVATE_KEY belum diset (node --env-file=.env).');
  const accountB = privateKeyToAccount((testerKey.startsWith('0x') ? testerKey : `0x${testerKey}`) as Hex);

  const publicClient = createPublicClient({ chain: viemBscTestnet, transport: http(rpcUrl) });
  const walletA = createWalletClient({ account: accountA, chain: viemBscTestnet, transport: http(rpcUrl) });
  const walletB = createWalletClient({ account: accountB, chain: viemBscTestnet, transport: http(rpcUrl) });

  const chainId = await publicClient.getChainId();
  if (chainId !== 97) fail(`chainId ${chainId}, bukan BSC testnet (97).`);

  const balA0 = await publicClient.getBalance({ address: accountA.address });
  console.log(`Pemain A (deployer): ${accountA.address} saldo ${balA0} wei`);
  console.log(`Pemain B (Tester)    : ${accountB.address}`);
  console.log(`Owner              : ${OWNER}`);

  const send = async (label: string, hashPromise: Promise<Hex>) => {
    const hash = await hashPromise;
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') fail(`Tx ${label} gagal: ${hash}`);
    console.log(`${label}: ${hash} (gas ${receipt.gasUsed})`);
    return hash;
  };

  // Danai pemain B untuk gas bila perlu.
  const balB = await publicClient.getBalance({ address: accountB.address });
  if (balB < 5_000_000_000_000_000n) {
    await send('fund B 0.01 tBNB', walletA.sendTransaction({ to: accountB.address, value: 10_000_000_000_000_000n }));
  }

  // Deploy duel.
  const artifact = JSON.parse(
    readFileSync(join(process.cwd(), 'artifacts/contracts/SealedStakeDuel.sol/SealedStakeDuel.json'), 'utf8'),
  ) as { abi: never[]; bytecode: Hex };
  let duel = process.env.DUEL_ADDRESS as Address | undefined;
  if (!duel) {
    const deployHash = await walletA.deployContract({
      abi: artifact.abi,
      bytecode: artifact.bytecode,
      args: [C_USDC_MOCK, OWNER],
    });
    const deployReceipt = await publicClient.waitForTransactionReceipt({ hash: deployHash });
    if (deployReceipt.status !== 'success' || !deployReceipt.contractAddress) fail(`Deploy gagal: ${deployHash}`);
    duel = deployReceipt.contractAddress;
    console.log(`deploy SealedStakeDuel: ${deployHash} (gas ${deployReceipt.gasUsed})`);
  } else {
    console.log(`Pakai kontrak duel yang sudah ter-deploy: ${duel}`);
  }
  console.log(`Kontrak duel: ${duel}`);

  const duelAbi = artifact.abi;
  const read = (functionName: string, args: unknown[] = []) =>
    publicClient.readContract({ address: duel, abi: duelAbi, functionName, args } as never) as Promise<never>;

  // FHE client (keyVerification Sepolia wajib untuk chain 97).
  setFhevmRuntimeConfig({});
  await initFhevmRuntime();
  const sepoliaClient = createPublicClient({
    chain: viemSepolia,
    transport: http(process.env.SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com'),
  });
  const fhevm = createFhevmClient({
    publicClient,
    chain: bscTestnet,
    options: { keyVerification: { chain: fhevmSepolia, client: sepoliaClient } },
  });

  // Kedua pemain: mint USDCMock, approve, wrap jadi cUSDCMock, setOperator.
  for (const [label, wallet, account] of [
    ['A', walletA, accountA],
    ['B', walletB, accountB],
  ] as const) {
    await send(`mint USDCMock ${label}`, wallet.writeContract({
      address: USDC_MOCK, abi: erc20Abi, functionName: 'mint', args: [account.address, WRAP_AMOUNT],
    }));
    await send(`approve ${label}`, wallet.writeContract({
      address: USDC_MOCK, abi: erc20Abi, functionName: 'approve', args: [C_USDC_MOCK, WRAP_AMOUNT],
    }));
    await send(`wrap cUSDCMock ${label}`, wallet.writeContract({
      address: C_USDC_MOCK, abi: wrapperAbi, functionName: 'wrap', args: [account.address, WRAP_AMOUNT],
    }));
    const until = Math.floor(Date.now() / 1000) + 3600;
    await send(`setOperator ${label}`, wallet.writeContract({
      address: C_USDC_MOCK, abi: wrapperAbi, functionName: 'setOperator', args: [duel, until],
    }));
  }

  const encStake = () =>
    fhevm.encryptValue({
      value: { type: 'euint64', value: STAKE },
      contractAddress: C_USDC_MOCK,
      userAddress: duel, // input terikat (token, duel): token melihat duel sebagai msg.sender
    });

  const s1 = await encStake();
  await send('createDuel A', walletA.writeContract({
    address: duel, abi: duelAbi, functionName: 'createDuel',
    args: [STAKE, s1.encryptedValue, s1.inputProof, 3600n, 3600n],
  } as never));
  const id = (await read('duelCount') as bigint) - 1n;
  console.log(`Duel id: ${id}`);

  const s2 = await encStake();
  await send('joinDuel B', walletB.writeContract({
    address: duel, abi: duelAbi, functionName: 'joinDuel',
    args: [id, s2.encryptedValue, s2.inputProof],
  } as never));

  // 3 ronde: A Batu vs B Gunting (A), A Batu vs B Kertas (B), A Kertas vs B Batu (A) -> A menang 2-1.
  const rounds: Array<[number, number]> = [[0, 2], [0, 1], [1, 0]];
  for (let r = 0; r < 3; r++) {
    const encA = await fhevm.encryptValue({
      value: { type: 'euint8', value: rounds[r][0] },
      contractAddress: duel,
      userAddress: accountA.address,
    });
    await send(`stance A ronde ${r}`, walletA.writeContract({
      address: duel, abi: duelAbi, functionName: 'submitStance',
      args: [id, encA.encryptedValue, encA.inputProof],
    } as never));
    const encB = await fhevm.encryptValue({
      value: { type: 'euint8', value: rounds[r][1] },
      contractAddress: duel,
      userAddress: accountB.address,
    });
    await send(`stance B ronde ${r}`, walletB.writeContract({
      address: duel, abi: duelAbi, functionName: 'submitStance',
      args: [id, encB.encryptedValue, encB.inputProof],
    } as never));
  }

  await send('sealResult', walletA.writeContract({
    address: duel, abi: duelAbi, functionName: 'sealResult', args: [id],
  } as never));

  const handle = (await read('resultHandle', [id])) as Hex;
  console.log(`result handle: ${handle}`);
  let clear: number | undefined;
  let proof: Hex | undefined;
  for (let attempt = 1; attempt <= 10; attempt++) {
    try {
      const res = await fhevm.decryptPublicValuesWithSignatures({ encryptedValues: [handle] });
      clear = Number(res.clearValues[0].value as bigint);
      proof = res.checkSignaturesArgs.decryptionProof;
      break;
    } catch (err) {
      console.log(`publicDecrypt percobaan ${attempt}/10: ${err instanceof Error ? err.message : err}`);
      if (attempt === 10) fail('publicDecrypt gagal 10x.');
      await new Promise((resolve) => setTimeout(resolve, 15_000));
    }
  }
  console.log(`cleartext hasil: ${clear} (1 = A menang)`);

  await send('finalizeDuel', walletA.writeContract({
    address: duel, abi: duelAbi, functionName: 'finalizeDuel', args: [id, clear, proof],
  } as never));

  const duelState = (await read('getDuel', [id])) as unknown[];
  console.log(`getDuel: playerA=${duelState[0]} playerB=${duelState[1]} phase=${duelState[5]} finalResult=${duelState[9]}`);
  const balA1 = await publicClient.getBalance({ address: accountA.address });
  const balB1 = await publicClient.getBalance({ address: accountB.address });
  console.log(`Saldo akhir A: ${balA1} wei, B: ${balB1} wei`);
  console.log('=== DUEL NYATA SELESAI ===');
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error('\nERROR:', err instanceof Error ? err.message : err);
  process.exit(1);
});
