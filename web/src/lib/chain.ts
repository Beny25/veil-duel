import { bscTestnet as fhevmBscTestnet, sepolia as fhevmSepolia } from '@fhevm/sdk/chains';
import { createFhevmClient, initFhevmRuntime, setFhevmRuntimeConfig } from '@fhevm/sdk/viem';
import {
  createPublicClient,
  createWalletClient,
  custom,
  http,
  parseAbi,
  type Account,
  type Address,
  type CustomTransport,
  type EIP1193Provider,
  type WalletClient,
} from 'viem';
import { bscTestnet, sepolia } from 'viem/chains';

export const DUEL_ADDRESS = '0x39472d920cf991358c2cdde02785286161a6f4d4' as Address;
export const C_USDC_MOCK = '0xbD875FBC6048461f703691793049Da082CeF9e78' as Address;
export const USDC_MOCK = '0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC' as Address;
export const STAKE = 1_000_000n; // 1 cUSDCMock (6 decimals), public tier
export const FAUCET_AMOUNT = 10_000_000n; // 10 USDCMock -> wrap to cUSDCMock
export const BSC_RPC = 'https://data-seed-prebsc-1-s1.binance.org:8545';
export const SEPOLIA_RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
export const EXPLORER = 'https://testnet.bscscan.com';

/** Real on-chain proof from duel id 1 (A vs Tester), 27 Dec 2026. */
export const PROOF_TXS = [
  { label: 'Create duel (sealed stake pull)', hash: '0x8a673fd49da61d91d7792a4aa744e25f5ebed8e633883997f6f7492a06554a24' },
  { label: 'Join duel (sealed stake pull)', hash: '0xdaa3e9a7cef5f232ed9c4403312d4ec79e0d6ae1697dbd2d547350dcac07c7e5' },
  { label: 'Submit stance (ciphertext only)', hash: '0x7fd2459f4346899ce148b60c308f926d7131977aef9b288b0140c4b818759834' },
  { label: 'Seal result (makePubliclyDecryptable)', hash: '0xea32758d76e8a6ea8cd035fb24b78005b35abf4798ef0d5c42904c63c662dae0' },
  { label: 'Finalize (FHE.checkSignatures + payout)', hash: '0x3e2886d93213c979bb03fb5411ca525a61dc01d896684f42d2b5820afb731853' },
] as const;

export const duelAbi = parseAbi([
  'function createDuel(uint64 stakeAmount, bytes32 encryptedStake, bytes inputProof, uint64 joinWindow, uint64 roundWindow) returns (uint256)',
  'function joinDuel(uint256 id, bytes32 encryptedStake, bytes inputProof)',
  'function submitStance(uint256 id, bytes32 encryptedStance, bytes inputProof)',
  'function sealResult(uint256 id)',
  'function finalizeDuel(uint256 id, uint8 clearResult, bytes decryptionProof)',
  'function cancelDuel(uint256 id)',
  'function claimJoinTimeout(uint256 id)',
  'function claimStanceTimeout(uint256 id)',
  'function getDuel(uint256 id) view returns (address playerA, address playerB, uint64 stakeAmount, uint64 joinDeadline, uint64 roundDeadline, uint8 phase, uint8 currentRound, bool submittedA, bool submittedB, uint8 finalResult)',
  'function resultHandle(uint256 id) view returns (bytes32)',
  'function duelCount() view returns (uint256)',
  'event DuelCreated(uint256 indexed id, address indexed playerA, uint64 stakeAmount, uint64 joinDeadline)',
  'event DuelJoined(uint256 indexed id, address indexed playerB)',
  'event StanceSubmitted(uint256 indexed id, uint8 round, address indexed player)',
  'event RoundResolved(uint256 indexed id, uint8 round)',
  'event ResultSealed(uint256 indexed id, bytes32 resultHandle)',
  'event DuelFinalized(uint256 indexed id, uint8 result)',
  'event DuelRefunded(uint256 indexed id)',
]);

/** Block the duel contract was deployed at (deploy tx receipt). */
export const DUEL_DEPLOY_BLOCK = 150_884_977n;
/**
 * Event-log RPC. Binance's public BSC testnet RPCs reject eth_getLogs
 * ("limit exceeded" even for tiny ranges); publicnode serves it with a
 * ~10k-block range cap, so proof queries chunk at 9k blocks.
 */
export const LOGS_RPC = 'https://bsc-testnet-rpc.publicnode.com';
const logsClient = createPublicClient({ chain: bscTestnet, transport: http(LOGS_RPC) });

export type ProofTx = { label: string; hash: string };

/**
 * Every tx that touched duel `id`, read live from contract events — so a
 * judge opening ?duel=<id> in any browser sees the full proof, including
 * the opponent's and the keeper's txs, not just this browser's history.
 */
export async function fetchDuelProof(id: bigint): Promise<ProofTx[]> {
  const latest = await logsClient.getBlockNumber();
  const CHUNK = 9_000n;
  const ranges: [bigint, bigint][] = [];
  for (let from = DUEL_DEPLOY_BLOCK; from <= latest; from += CHUNK) {
    ranges.push([from, from + CHUNK - 1n > latest ? latest : from + CHUNK - 1n]);
  }
  const batches = await Promise.all(
    ranges.map(([fromBlock, toBlock]) =>
      logsClient.getContractEvents({ address: DUEL_ADDRESS, abi: duelAbi, args: { id }, fromBlock, toBlock }),
    ),
  );
  type DuelLog = {
    eventName: string;
    args: Record<string, unknown>;
    blockNumber: bigint;
    logIndex: number;
    transactionHash: string;
  };
  const logs = (batches.flat() as unknown as DuelLog[]).sort((a, b) =>
    a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1,
  );

  const labelFor = (log: DuelLog): string => {
    const args = log.args as Record<string, unknown>;
    switch (log.eventName) {
      case 'DuelCreated':
        return `Create duel by ${short(args.playerA as string)} (sealed stake pull)`;
      case 'DuelJoined':
        return `Join duel by ${short(args.playerB as string)} (sealed stake pull)`;
      case 'StanceSubmitted':
        return `Stance round ${Number(args.round) + 1} by ${short(args.player as string)} (ciphertext)`;
      case 'RoundResolved':
        return `Round ${Number(args.round) + 1} resolved (score stays encrypted)`;
      case 'ResultSealed':
        return 'Seal result (makePubliclyDecryptable)';
      case 'DuelFinalized':
        return `Finalize (FHE.checkSignatures + payout, result ${Number(args.result)})`;
      case 'DuelRefunded':
        return 'Duel refunded (stake returned encrypted)';
      default:
        return log.eventName;
    }
  };

  // One row per tx; a stance that resolves its round emits two events in
  // the same tx, so merge their labels instead of duplicating the hash.
  const byHash = new Map<string, string[]>();
  for (const log of logs) {
    const labels = byHash.get(log.transactionHash) ?? [];
    labels.push(labelFor(log));
    byHash.set(log.transactionHash, labels);
  }
  return [...byHash.entries()].map(([hash, labels]) => ({ label: labels.join(' + '), hash }));
}

export const tokenAbi = parseAbi([
  'function confidentialBalanceOf(address account) view returns (bytes32)',
  'function setOperator(address operator, uint48 until)',
  'function isOperator(address holder, address spender) view returns (bool)',
  'function wrap(address to, uint256 amount) returns (bytes32)',
]);

export const usdcAbi = parseAbi([
  'function mint(address to, uint256 amount)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function balanceOf(address account) view returns (uint256)',
]);

export const publicClient = createPublicClient({ chain: bscTestnet, transport: http(BSC_RPC) });

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

export function injectedProvider(): EIP1193Provider | undefined {
  return typeof window !== 'undefined' ? window.ethereum : undefined;
}

export type DuelWalletClient = WalletClient<CustomTransport, typeof bscTestnet, Account>;

export function makeWalletClient(account: Address): DuelWalletClient {
  const provider = injectedProvider();
  if (!provider) throw new Error('No injected wallet found. Install MetaMask or Rabby, then reload.');
  return createWalletClient({ account, chain: bscTestnet, transport: custom(provider) });
}

export async function ensureBscTestnet(): Promise<void> {
  const provider = injectedProvider();
  if (!provider) throw new Error('No injected wallet found. Install MetaMask or Rabby, then reload.');
  try {
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x61' }] });
  } catch {
    await provider.request({
      method: 'wallet_addEthereumChain',
      params: [
        {
          chainId: '0x61',
          chainName: 'BNB Smart Chain Testnet',
          nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
          rpcUrls: [BSC_RPC],
          blockExplorerUrls: [EXPLORER],
        },
      ],
    });
  }
}

type FhevmClient = ReturnType<typeof createFhevmClient>;
let fhevmPromise: Promise<FhevmClient> | undefined;

/**
 * FHE client for BSC testnet. Chain 97 has no KMSGeneration contract, so
 * FHE public-key/CRS verification must run against Sepolia (Stage 0 lesson).
 */
export function getFhevm(): Promise<FhevmClient> {
  if (!fhevmPromise) {
    fhevmPromise = (async () => {
      setFhevmRuntimeConfig({});
      await initFhevmRuntime();
      const sepoliaClient = createPublicClient({ chain: sepolia, transport: http(SEPOLIA_RPC) });
      return createFhevmClient({
        publicClient,
        chain: fhevmBscTestnet,
        options: { keyVerification: { chain: fhevmSepolia, client: sepoliaClient } },
      });
    })();
  }
  return fhevmPromise;
}

export const short = (a?: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '—');
export const fmtCusd = (v: bigint) => (Number(v) / 1_000_000).toLocaleString('en-US', { maximumFractionDigits: 2 });
