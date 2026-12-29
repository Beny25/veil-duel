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
  type Hex,
  type WalletClient,
} from 'viem';
import { bscTestnet, sepolia } from 'viem/chains';

export const DUEL_ADDRESS = '0x39472d920cf991358c2cdde02785286161a6f4d4' as Address;
export const C_USDC_MOCK = '0xbD875FBC6048461f703691793049Da082CeF9e78' as Address;
export const USDC_MOCK = '0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC' as Address;
export const STAKE = 1_000_000n; // 1 cUSDCMock (6 decimals), public tier
export const FAUCET_AMOUNT = 10_000_000n; // 10 USDCMock -> wrap to cUSDCMock
// Standard-port (443) public RPC. The old Binance data-seed endpoint on
// port 8545 hangs from some mobile networks / in-app wallet browsers
// (OKX mobile balance peek timed out at 15s, 28 Dec 2026), so it is not
// used for reads anymore.
export const BSC_RPC = 'https://bsc-testnet-rpc.publicnode.com';
/** Read-only RPCs for the balance-handle read, tried in order. */
export const READ_RPCS = [
  'https://bsc-testnet-rpc.publicnode.com',
  'https://97.rpc.thirdweb.com',
  'https://bsc-testnet.drpc.org',
] as const;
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
 * Event-log RPCs, tried in order. Binance's public BSC testnet RPCs
 * (data-seed-*) reject eth_getLogs outright ("limit exceeded", code
 * -32005, even for a 10-block range — rechecked 27 Dec 2026), so they
 * cannot serve proof queries and are not in this list.
 * - publicnode: archive eth_call + ~10k-block getLogs cap.
 * - thirdweb keyless: 1k-block getLogs cap, rate-limited, last resort.
 */
const LOGS_RPCS = [
  { url: 'https://bsc-testnet-rpc.publicnode.com', chunk: 9_000n, archive: true },
  { url: 'https://97.rpc.thirdweb.com', chunk: 1_000n, archive: false },
] as const;

export type ProofTx = { label: string; hash: string };

type DuelLog = {
  eventName: string;
  args: Record<string, unknown>;
  blockNumber: bigint;
  logIndex: number;
  transactionHash: string;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retry a single RPC request with backoff; public RPCs flap/rate-limit. */
async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i < attempts - 1) await sleep(600 * (i + 1) ** 2);
    }
  }
  throw lastErr;
}

async function fetchDuelProofFrom(
  rpc: (typeof LOGS_RPCS)[number],
  id: bigint,
): Promise<DuelLog[]> {
  const client = createPublicClient({ chain: bscTestnet, transport: http(rpc.url) });
  const latest = await withRetry(() => client.getBlockNumber());
  const getLogs = (fromBlock: bigint, toBlock: bigint) =>
    withRetry(() =>
      client.getContractEvents({
        address: DUEL_ADDRESS,
        abi: duelAbi,
        args: { id },
        fromBlock,
        toBlock,
      }),
    ) as Promise<DuelLog[]>;

  const logs: DuelLog[] = [];
  if (rpc.archive) {
    // Binary-search the DuelCreated block via archive duelCount() calls,
    // so the getLogs scan starts at the duel itself instead of deploy.
    // (Scanning deploy->latest in parallel chunks grows without bound
    // and bursts public-RPC rate limits — the duel #5 proof failure.)
    const countAt = (blockNumber: bigint) =>
      withRetry(() =>
        client.readContract({
          address: DUEL_ADDRESS,
          abi: duelAbi,
          functionName: 'duelCount',
          blockNumber,
        }),
      );
    if ((await countAt(latest)) <= id) throw new Error('duel not on chain yet');
    let lo = DUEL_DEPLOY_BLOCK;
    let hi = latest;
    while (lo < hi) {
      const mid = (lo + hi) / 2n;
      if ((await countAt(mid)) > id) hi = mid;
      else lo = mid + 1n;
    }
    // Forward sequentially from creation; a duel's life is short, so
    // this is normally one chunk. Stop at the terminal event.
    for (let from = lo; from <= latest; from += rpc.chunk) {
      const to = from + rpc.chunk - 1n > latest ? latest : from + rpc.chunk - 1n;
      const batch = await getLogs(from, to);
      logs.push(...batch);
      if (batch.some((l) => l.eventName === 'DuelFinalized' || l.eventName === 'DuelRefunded')) break;
    }
  } else {
    // No archive guarantee: scan backwards from latest in small chunks,
    // sequentially, until DuelCreated shows up (recent duels: a chunk
    // or two). Cap the scan so an old duel cannot spin forever here.
    const MAX_CHUNKS = 40;
    let to = latest;
    for (let i = 0; i < MAX_CHUNKS && to >= DUEL_DEPLOY_BLOCK; i++) {
      const from = to - rpc.chunk + 1n < DUEL_DEPLOY_BLOCK ? DUEL_DEPLOY_BLOCK : to - rpc.chunk + 1n;
      const batch = await getLogs(from, to);
      logs.push(...batch);
      if (batch.some((l) => l.eventName === 'DuelCreated')) break;
      if (from === DUEL_DEPLOY_BLOCK) break;
      to = from - 1n;
      if (i === MAX_CHUNKS - 1) throw new Error('duel events beyond fallback scan depth');
    }
  }
  return logs.sort((a, b) =>
    a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1,
  );
}

/**
 * Every tx that touched duel `id`, read live from contract events — so a
 * judge opening ?duel=<id> in any browser sees the full proof, including
 * the opponent's and the keeper's txs, not just this browser's history.
 */
export async function fetchDuelProof(id: bigint): Promise<ProofTx[]> {
  let logs: DuelLog[] | undefined;
  for (const rpc of LOGS_RPCS) {
    try {
      logs = await fetchDuelProofFrom(rpc, id);
      if (logs.length > 0) break;
    } catch {
      // fall through to the next RPC; error text stays human in the UI
    }
  }
  if (!logs || logs.length === 0) throw new Error('public RPC unavailable');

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

/**
 * Encrypted balance handle for `account`, read over public RPCs with
 * sequential fallback. This is a read-only eth_call, so it must not
 * depend on the wallet provider or on one RPC endpoint: a single
 * endpoint hanging (data-seed :8545 from OKX mobile) froze the eye
 * peek before the permit signature was ever requested. The wallet is
 * only needed afterwards, to sign the decryption permit.
 */
export async function readBalanceHandle(account: Address): Promise<Hex> {
  for (const url of READ_RPCS) {
    try {
      const client = createPublicClient({
        chain: bscTestnet,
        transport: http(url, { timeout: 7_000, retryCount: 0 }),
      });
      return (await withTimeout(
        client.readContract({
          address: C_USDC_MOCK,
          abi: tokenAbi,
          functionName: 'confidentialBalanceOf',
          args: [account],
        }),
        8_000,
        '[KMS/relayer communication] balance handle read',
      )) as Hex;
    } catch {
      // fall through to the next public RPC
    }
  }
  throw new Error(
    '[KMS/relayer communication] Balance handle read failed on every public RPC. Check your connection and try again.',
  );
}

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

export function injectedProvider(): EIP1193Provider | undefined {
  return typeof window !== 'undefined' ? window.ethereum : undefined;
}

/**
 * WalletConnect (Reown) for plain mobile browsers with no injected
 * wallet: QR on desktop, deep-link into the wallet app on phones.
 * The project ID is a public identifier (it ships in the frontend
 * bundle by design); the domain allowlist in the Reown dashboard is
 * what stops other sites reusing it. Added 30 Dec 2026 at Beny's ask.
 */
export const REOWN_PROJECT_ID = '5194488ab401df6dd9c95f1e360d29b4';

type WcProvider = EIP1193Provider & {
  accounts: string[];
  chainId: number;
  signer: {
    request: (args: { method: string; params?: unknown }, chain?: string) => Promise<unknown>;
  };
  session?: {
    namespaces?: Record<string, { chains?: string[]; accounts?: string[] }>;
  };
  enable: () => Promise<string[]>;
  disconnect: () => Promise<void>;
  on: (event: string, listener: (...args: never[]) => void) => void;
};

let wcProvider: WcProvider | undefined;
let wcPromise: Promise<WcProvider> | undefined;

async function initWalletConnect(): Promise<WcProvider> {
  if (wcProvider) return wcProvider;
  if (!wcPromise) {
    wcPromise = (async () => {
      const { EthereumProvider } = await import('@walletconnect/ethereum-provider');
      const provider = await EthereumProvider.init({
        projectId: REOWN_PROJECT_ID,
        chains: [97],
        // 56/1 as optional fallbacks: some wallets approve the session
        // without 97 when BSC Testnet is not added in the wallet yet,
        // and a session with no approved chain at all is useless. The
        // add/switch methods let us ask the wallet to add 97 after.
        optionalChains: [97, 56, 1],
        optionalMethods: [
          'wallet_addEthereumChain',
          'wallet_switchEthereumChain',
          'eth_signTypedData_v4',
          'personal_sign',
        ],
        showQrModal: true,
        rpcMap: { 97: BSC_RPC },
        metadata: {
          name: 'Veil Duel',
          description: 'Confidential P2P stake settlement on BNB Chain testnet',
          url: 'https://veil-duel-wheat.vercel.app',
          icons: ['https://veil-duel-wheat.vercel.app/logo-veil-duel.png'],
        },
      });
      wcProvider = provider as unknown as WcProvider;
      return wcProvider;
    })();
    wcPromise.catch(() => {
      wcPromise = undefined;
    });
  }
  return wcPromise;
}

/** Provider that should sign right now: a live WalletConnect session
 *  wins, otherwise the injected wallet. */
export function activeProvider(): EIP1193Provider | undefined {
  if (wcProvider?.session) return wcProvider;
  return injectedProvider();
}

export function isWalletConnectActive(): boolean {
  return Boolean(wcProvider?.session);
}

function wcSessionChains(provider: WcProvider): string[] {
  const ns = provider.session?.namespaces?.eip155;
  const fromAccounts = (ns?.accounts ?? []).map((a) => a.split(':').slice(0, 2).join(':'));
  return [...new Set([...(ns?.chains ?? []), ...fromAccounts])];
}

/**
 * Open the WalletConnect QR / deep-link flow and return the account.
 * If the wallet approved the session without BSC Testnet (network not
 * added in the wallet yet), every provider.request() dies locally with
 * "Missing or invalid. request() chainId: eip155:97" before reaching
 * the wallet — including the add-network request itself. So the
 * add-network request goes through the universal signer routed on a
 * chain the session does cover; after the wallet adds 97 we poll the
 * session, and if it never learns the chain we re-pair once (the
 * wallet has the network now, so the fresh session includes it).
 */
export async function connectWalletConnect(): Promise<Address> {
  const provider = await initWalletConnect();
  let accounts = await provider.enable();
  if (!wcSessionChains(provider).includes('eip155:97')) {
    const routeChain = wcSessionChains(provider)[0] ?? 'eip155:1';
    await withTimeout(
      provider.signer.request(
        { method: 'wallet_addEthereumChain', params: [BSC_TESTNET_ADD_PARAMS] },
        routeChain,
      ),
      60_000,
      '[signer] wallet add chain',
    );
    for (let i = 0; i < 15 && !wcSessionChains(provider).includes('eip155:97'); i++) {
      await sleep(1_000);
    }
    if (!wcSessionChains(provider).includes('eip155:97')) {
      await provider.disconnect().catch(() => undefined);
      accounts = await provider.enable();
    }
  }
  const account = (accounts[0] ?? provider.accounts[0]) as Address | undefined;
  if (!account) throw new Error('[wallet] WalletConnect returned no account. Try again.');
  return account;
}

/** Restore a previous WalletConnect session after refresh, if any.
 *  Only initialises the (heavy) WC bundle when a session marker from a
 *  previous visit exists, so injected-wallet visitors never pay for it. */
export async function restoreWalletConnect(): Promise<Address | undefined> {
  try {
    const hasSession = Object.keys(localStorage).some((k) => k.startsWith('wc@2:'));
    if (!hasSession) return undefined;
    const provider = await initWalletConnect();
    if (!provider.session) return undefined;
    return provider.accounts[0] as Address | undefined;
  } catch {
    return undefined;
  }
}

export async function disconnectWalletConnect(): Promise<void> {
  if (!wcProvider?.session) return;
  await wcProvider.disconnect().catch(() => undefined);
}

export type DuelWalletClient = WalletClient<CustomTransport, typeof bscTestnet, Account>;

export function makeWalletClient(account: Address): DuelWalletClient {
  const provider = activeProvider();
  if (!provider) throw new Error('No wallet connected. Connect a wallet, then try again.');
  return createWalletClient({ account, chain: bscTestnet, transport: custom(provider) });
}

/** Reject with a labelled error instead of hanging silently forever. */
export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s with no response.`)), ms),
    ),
  ]);
}

const BSC_TESTNET_ADD_PARAMS = {
  chainId: '0x61',
  chainName: 'BNB Smart Chain Testnet',
  nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
  rpcUrls: [BSC_RPC],
  blockExplorerUrls: [EXPLORER],
};

/** Current chain as hex. WalletConnect answers eth_chainId with a
 *  number (97), injected wallets with a hex string ('0x61') — and a
 *  WalletConnect session that does not cover 97 throws instead of
 *  answering, which reads as "not on 97" here. */
async function readChainIdHex(provider: EIP1193Provider): Promise<string | undefined> {
  const raw = await withTimeout(
    provider.request({ method: 'eth_chainId' }) as Promise<string | number>,
    10_000,
    '[signer] wallet chain check',
  ).catch(() => undefined);
  if (typeof raw === 'number') return `0x${raw.toString(16)}`;
  if (typeof raw === 'string') return raw.toLowerCase();
  return undefined;
}

/**
 * Land the wallet on BSC Testnet (97) and prove it before returning:
 * already there -> done (a redundant switch hangs some in-app wallet
 * browsers, OKX froze the balance peek that way); wrong chain ->
 * switch; chain missing in the wallet -> ask the wallet to add it
 * (name/RPC/symbol/explorer supplied), then switch; finally re-read
 * eth_chainId until it says 97 or fail with a labelled error. The app
 * never continues on an unverified chain. (Beny, 30 Dec 2026:
 * "aplikasi yang minta tambahkan jaringannya otomatis, lalu pindah
 * dan verifikasi chain 97 sebelum lanjut".)
 */
export async function ensureBscTestnet(): Promise<void> {
  const provider = activeProvider();
  if (!provider) throw new Error('No wallet connected. Connect a wallet, then try again.');
  if ((await readChainIdHex(provider)) === '0x61') return;

  const switchChain = () =>
    withTimeout(
      provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x61' }] }) as Promise<unknown>,
      60_000,
      '[signer] wallet chain switch',
    );
  const addChain = () =>
    withTimeout(
      provider.request({ method: 'wallet_addEthereumChain', params: [BSC_TESTNET_ADD_PARAMS] }) as Promise<unknown>,
      60_000,
      '[signer] wallet add chain',
    );

  try {
    await switchChain();
  } catch (e) {
    // A user rejection (4001) must surface, not trigger another prompt.
    // Anything else (4902 missing chain, WalletConnect session without
    // 97, assorted wallet errors) means: ask the wallet to add the
    // network, then switch to it.
    const code = (e as { code?: number })?.code;
    const message = e instanceof Error ? e.message : String(e);
    if (code === 4001 || /rejected|denied/i.test(message)) throw e;
    await addChain();
    // MetaMask switches to a freshly added chain itself; WalletConnect
    // sessions learn the new chain asynchronously. Give the session a
    // moment, then switch explicitly if still needed.
    for (let i = 0; i < 10; i++) {
      if ((await readChainIdHex(provider)) === '0x61') return;
      await sleep(1_000);
    }
    await switchChain().catch(() => undefined);
  }

  // Verify, do not assume: poll eth_chainId until it reports 97.
  for (let i = 0; i < 10; i++) {
    if ((await readChainIdHex(provider)) === '0x61') return;
    await sleep(1_000);
  }
  throw new Error(
    '[wallet] Still not on BSC Testnet (97). Switch to BNB Smart Chain Testnet in your wallet, then tap Try Again.',
  );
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
    // A failed init must not poison every later attempt.
    fhevmPromise.catch(() => {
      fhevmPromise = undefined;
    });
  }
  return fhevmPromise;
}

export const short = (a?: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '—');
export const fmtCusd = (v: bigint) => (Number(v) / 1_000_000).toLocaleString('en-US', { maximumFractionDigits: 2 });
