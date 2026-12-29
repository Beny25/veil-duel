import { useCallback, useEffect, useRef, useState } from 'react';
import { maxUint256, parseEventLogs, type Address, type Hex } from 'viem';
import {
  C_USDC_MOCK,
  DUEL_ADDRESS,
  EXPLORER,
  FAUCET_AMOUNT,
  PROOF_TXS,
  STAKE,
  USDC_MOCK,
  activeProvider,
  connectWalletConnect,
  disconnectWalletConnect,
  duelAbi,
  type DuelWalletClient,
  ensureBscTestnet,
  fetchDuelProof,
  fmtCusd,
  getFhevm,
  injectedProvider,
  makeWalletClient,
  publicClient,
  readBalanceHandle,
  restoreWalletConnect,
  short,
  tokenAbi,
  usdcAbi,
  withTimeout,
} from './lib/chain';

const ONBOARD_KEY = 'veil_duel_onboarded_v1';
const PHASES = ['Open', 'Active', 'Awaiting seal', 'Sealed', 'Finalized', 'Refunded'] as const;
// Contract stances: 0 Rock, 1 Paper, 2 Scissors.
// Strike(0) beats Feint(2), Guard(1) beats Strike(0), Feint(2) beats Guard(1).
const STANCES = [
  { value: 0, name: 'Strike', beats: 'beats Feint', glyph: '⚔', audio: '/audio/pick-strike.mp3' },
  { value: 1, name: 'Guard', beats: 'beats Strike', glyph: '⛨', audio: '/audio/pick-guard.mp3' },
  { value: 2, name: 'Feint', beats: 'beats Guard', glyph: '✦', audio: '/audio/pick-feint.mp3' },
] as const;
const SOUND_KEY = 'veil_duel_sound';
// Faucet onboarding panel: dismiss/success remembered for this browser
// session only, so a fresh visit offers test tokens again.
const FAUCET_PANEL_KEY = 'veil_duel_faucet_panel_v1';

type Duel = {
  playerA: Address;
  playerB: Address;
  stakeAmount: bigint;
  joinDeadline: bigint;
  roundDeadline: bigint;
  phase: number;
  currentRound: number;
  submittedA: boolean;
  submittedB: boolean;
  finalResult: number;
};

type TxLog = { label: string; hash: string; duelId?: string };
type Stage = 'idle' | 'encrypting' | 'submitting' | 'sealed';

const errMsg = (e: unknown) => {
  const m = e instanceof Error ? e.message : String(e);
  return m.length > 220 ? `${m.slice(0, 220)}…` : m;
};

type TxError = { message: string; hash?: string };

/** Raw viem/wallet errors never reach the screen: a labelled one-liner,
 *  hash kept aside for a short BscScan link (the raw timeout dump with a
 *  full hash overflowed the arena on OKX mobile, 28 Dec 2026). */
const describeTxError = (e: unknown): TxError => {
  const raw = e instanceof Error ? e.message : String(e);
  const hash = raw.match(/0x[0-9a-fA-F]{64}/)?.[0];
  if (/timed out while waiting for transaction/i.test(raw))
    return {
      hash,
      message:
        '[network] Transaction sent, but confirmation timed out. It may still land — check BscScan before retrying, so you do not pay twice.',
    };
  if (/rejected|denied/i.test(raw))
    return { message: '[wallet] Signature rejected in wallet. Nothing was sent.' };
  if (/missing or invalid.*chainId/i.test(raw))
    return {
      message:
        '[wallet] Your wallet session does not include BSC Testnet (97) yet. Add BNB Smart Chain Testnet in your wallet, then disconnect here and connect again.',
    };
  if (/reverted/i.test(raw))
    return { hash, message: '[on-chain] Transaction reverted. No stake moved.' };
  if (/insufficient funds/i.test(raw))
    return {
      message:
        '[wallet] Not enough tBNB for gas on BSC Testnet (97). Top up from the faucet and try again.',
    };
  const first = raw.split('\n')[0].replace(/\s*Version: viem@[\d.]+/i, '').trim();
  const labelled = first.startsWith('[') ? first : `[network] ${first}`;
  return { hash, message: labelled.length > 200 ? `${labelled.slice(0, 200)}…` : labelled };
};

export default function App() {
  const [account, setAccount] = useState<Address | undefined>();
  const [balance, setBalance] = useState<bigint | undefined>(); // undefined = hidden ••••
  const [balanceBusy, setBalanceBusy] = useState(false);
  const [duelId, setDuelId] = useState<string>(() => {
    const q = new URLSearchParams(location.search).get('duel');
    return q && /^\d+$/.test(q) ? q : '';
  });
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [duel, setDuel] = useState<Duel | undefined>();
  const [duelLoadedId, setDuelLoadedId] = useState<string | undefined>();
  const [busy, setBusy] = useState<string>('');
  const [busySince, setBusySince] = useState(0);
  const [processing, setProcessing] = useState<
    { title: string; steps: string[]; step: number; startedAt: number } | undefined
  >();
  const [peekError, setPeekError] = useState('');
  const [stage, setStage] = useState<Stage>('idle');
  const [stageSecs, setStageSecs] = useState(0);
  const [txError, setTxError] = useState<TxError | undefined>();
  const txRetry = useRef<(() => void) | undefined>(undefined);
  const [notice, setNotice] = useState('');
  const [txs, setTxs] = useState<TxLog[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('veil_duel_txs') ?? '[]') as TxLog[];
    } catch {
      return [];
    }
  });
  const [showWalletMenu, setShowWalletMenu] = useState(false);
  const [addressCopied, setAddressCopied] = useState(false);
  const [showProof, setShowProof] = useState(false);
  const [duelNotFound, setDuelNotFound] = useState(false);
  const [chosenStance, setChosenStance] = useState<number | undefined>();
  const [chainProof, setChainProof] = useState<{ id: string; txs: { label: string; hash: string }[] } | undefined>();
  const [proofBusy, setProofBusy] = useState(false);
  const [proofError, setProofError] = useState('');
  const [showOnboard, setShowOnboard] = useState(
    () => !localStorage.getItem(ONBOARD_KEY) && !new URLSearchParams(location.search).has('enter'),
  );
  const [soundOn, setSoundOn] = useState(() => localStorage.getItem(SOUND_KEY) !== '0');
  // Visibility never depends on decrypting the balance: session flag only.
  const [showFaucetPanel, setShowFaucetPanel] = useState(
    () => sessionStorage.getItem(FAUCET_PANEL_KEY) !== 'hidden',
  );
  const hideFaucetPanel = () => {
    sessionStorage.setItem(FAUCET_PANEL_KEY, 'hidden');
    setShowFaucetPanel(false);
  };
  const [resultPopupDismissedFor, setResultPopupDismissedFor] = useState<string | undefined>();
  const [finalizeError, setFinalizeError] = useState<TxError | undefined>();
  const [finalizeDismissedFor, setFinalizeDismissedFor] = useState<string | undefined>();
  const autoFinalizeAttemptedFor = useRef<string | undefined>(undefined);
  const resultAudioPlayedFor = useRef<string | undefined>(undefined);
  const stageTimer = useRef<number | undefined>(undefined);
  const pickAudio = useRef<HTMLAudioElement | undefined>(undefined);

  const toggleSound = () => {
    setSoundOn((prev) => {
      localStorage.setItem(SOUND_KEY, prev ? '0' : '1');
      if (prev) pickAudio.current?.pause();
      return !prev;
    });
  };

  /** Game announcer lines. Pick lines only ever fire from the player's own
   *  stance buttons — never for the opponent/keeper. */
  const playAnnouncer = useCallback(
    (src: string) => {
      if (!soundOn) return;
      pickAudio.current?.pause();
      const audio = new Audio(src);
      audio.volume = 0.75;
      pickAudio.current = audio;
      audio.play().catch(() => {}); // a blocked play must never break the duel
    },
    [soundOn],
  );
  const playPickSound = (value: number) => {
    const src = STANCES.find((s) => s.value === value)?.audio;
    if (src) playAnnouncer(src);
  };

  const logTx = useCallback((label: string, hash: string, forDuelId?: string) => {
    setTxs((prev) => {
      const next = [{ label, hash, duelId: forDuelId }, ...prev].slice(0, 24);
      localStorage.setItem('veil_duel_txs', JSON.stringify(next));
      return next;
    });
  }, []);

  const startStage = (s: Stage) => {
    setStage(s);
    setStageSecs(0);
    window.clearInterval(stageTimer.current);
    stageTimer.current = window.setInterval(() => setStageSecs((v) => v + 1), 1000);
  };
  const endStage = () => {
    window.clearInterval(stageTimer.current);
    setStage('idle');
  };

  const refreshDuel = useCallback(async (idStr?: string): Promise<Duel | undefined> => {
    const id = (idStr ?? duelId).trim();
    if (!/^\d+$/.test(id)) return undefined;
    // ?duel=99 before that duel exists must say "not found", never render
    // timeout buttons against an empty struct that would just revert.
    const count = (await publicClient.readContract({
      address: DUEL_ADDRESS,
      abi: duelAbi,
      functionName: 'duelCount',
    })) as bigint;
    if (BigInt(id) >= count) {
      setDuel(undefined);
      setDuelLoadedId(undefined);
      setDuelNotFound(true);
      return undefined;
    }
    const r = (await publicClient.readContract({
      address: DUEL_ADDRESS,
      abi: duelAbi,
      functionName: 'getDuel',
      args: [BigInt(id)],
    })) as unknown as [Address, Address, bigint, bigint, bigint, number, number, boolean, boolean, number];
    if (r[0] === '0x0000000000000000000000000000000000000000') {
      setDuel(undefined);
      setDuelLoadedId(undefined);
      setDuelNotFound(true);
      return undefined;
    }
    const fresh: Duel = {
      playerA: r[0],
      playerB: r[1],
      stakeAmount: r[2],
      joinDeadline: r[3],
      roundDeadline: r[4],
      phase: Number(r[5]),
      currentRound: Number(r[6]),
      submittedA: r[7],
      submittedB: r[8],
      finalResult: Number(r[9]),
    };
    setDuelNotFound(false);
    setDuelLoadedId(id);
    setDuel(fresh);
    return fresh;
  }, [duelId]);

  /** Show a tx failure as the elegant labelled popup with Try Again —
   *  never the raw viem dump. A confirmation timeout retries by
   *  re-reading chain state, not by resending a tx that may have landed. */
  const failTx = useCallback(
    (e: unknown, retry?: () => void) => {
      const described = describeTxError(e);
      txRetry.current = described.message.includes('confirmation timed out')
        ? () => {
            refreshDuel().catch(() => undefined);
          }
        : retry;
      setTxError(described);
    },
    [refreshDuel],
  );

  useEffect(() => {
    if (!duelId) return;
    // Poll faster while the result is being sealed/finalized (often by
    // the keeper) so the result popup appears on its own, no click.
    const ms = duel && (duel.phase === 2 || duel.phase === 3) ? 3000 : 8000;
    const t = window.setInterval(() => refreshDuel().catch(() => undefined), ms);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [duelId, refreshDuel, duel?.phase]);

  // Restore an already-authorized wallet after refresh / opening a shared
  // ?duel=<id> link. eth_accounts never prompts; without this the player
  // looks like a spectator, so stance cards vanish and Create unlocks
  // even though the wallet is still connected in OKX/MetaMask.
  useEffect(() => {
    const provider = injectedProvider();
    let cancelled = false;
    if (!provider) {
      // Plain mobile browser: restore a previous WalletConnect session.
      void restoreWalletConnect().then((restored) => {
        if (!cancelled && restored) {
          setAccount(restored);
          setBalance(undefined);
          setChosenStance(undefined);
          setShowWalletMenu(false);
        }
      });
      return () => {
        cancelled = true;
      };
    }
    const applyAccounts = (accounts: Address[]) => {
      if (cancelled) return;
      setAccount(accounts[0]);
      setBalance(undefined); // a peeked balance never survives account changes
      setChosenStance(undefined);
      setShowWalletMenu(false);
    };
    const restore = () =>
      withTimeout(
        provider.request({ method: 'eth_accounts' }) as Promise<Address[]>,
        5_000,
        '[signer] wallet account restore',
      )
        .then((accounts) => {
          if (accounts[0]) applyAccounts(accounts);
        })
        .catch(() => undefined);
    void restore();
    // Some in-app wallet browsers inject/authorize a beat after first paint.
    const retry = window.setTimeout(() => void restore(), 800);
    const onAccountsChanged = (accounts: Address[]) => applyAccounts(accounts);
    provider.on?.('accountsChanged', onAccountsChanged);
    return () => {
      cancelled = true;
      window.clearTimeout(retry);
      provider.removeListener?.('accountsChanged', onAccountsChanged);
    };
  }, []);

  // Load ?duel=<id> on first paint, and whenever a new ID is typed
  // (debounced so typing "99" doesn't flash duel 9 first).
  useEffect(() => {
    if (!duelId) return;
    const t = window.setTimeout(() => refreshDuel(duelId).catch(() => undefined), 600);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [duelId]);

  // Proof modal reads the opened duel's events from chain (every player's
  // txs, keeper included), not just this browser's local history.
  useEffect(() => {
    if (!showProof || !/^\d+$/.test(duelId) || duelNotFound) return;
    let cancelled = false;
    setProofBusy(true);
    setProofError('');
    fetchDuelProof(BigInt(duelId))
      .then((txs) => {
        if (!cancelled) setChainProof({ id: duelId, txs });
      })
      .catch((e) => {
        if (!cancelled) setProofError(errMsg(e));
      })
      .finally(() => {
        if (!cancelled) setProofBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [showProof, duelId, duelNotFound]);

  // Tick once a second while a deadline matters or processing popup shows.
  useEffect(() => {
    if (!processing && !busy && (!duel || (duel.phase !== 0 && duel.phase !== 1))) return;
    setNow(Math.floor(Date.now() / 1000));
    const t = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => window.clearInterval(t);
  }, [duel, processing, busy]);

  useEffect(() => {
    if (busy) setBusySince(Math.floor(Date.now() / 1000));
  }, [busy]);

  // Escape closes the wallet menu, same as tapping outside it.
  useEffect(() => {
    if (!showWalletMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowWalletMenu(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showWalletMenu]);

  /** Set the duel ID and mirror it into ?duel=<id> so refresh/share keep it. */
  const setDuelIdUrl = useCallback((id: string) => {
    setDuelId(id);
    const url = new URL(location.href);
    if (id) url.searchParams.set('duel', id);
    else url.searchParams.delete('duel');
    history.replaceState(null, '', url);
  }, []);

  async function connect() {
    setTxError(undefined);
    try {
      const provider = injectedProvider();
      if (!provider) {
        // No injected wallet (plain mobile browser): WalletConnect
        // QR / deep-link into the wallet app instead of a dead end.
        setNotice('Opening WalletConnect — approve in your wallet app. If asked, approve adding BNB Smart Chain Testnet too.');
        const wcAccount = await connectWalletConnect();
        await ensureBscTestnet();
        setAccount(wcAccount);
        setBalance(undefined);
        setNotice('Wallet connected via WalletConnect on BSC Testnet (97). Your cUSDCMock balance stays hidden until you peek.');
        return;
      }
      const accounts = (await provider.request({ method: 'eth_requestAccounts' })) as Address[];
      await ensureBscTestnet();
      setAccount(accounts[0]);
      setBalance(undefined); // never carry a peeked balance across accounts
      setNotice('Wallet connected on BSC Testnet (97). Your cUSDCMock balance stays hidden until you peek.');
    } catch (e) {
      failTx(e, () => void connect());
    }
  }

  /** Wallet menu: copy the full connected address. */
  async function copyAddress() {
    if (!account) return;
    try {
      await navigator.clipboard.writeText(account);
    } catch {
      // In-app wallet browsers may block the async clipboard; fall back.
      const ta = document.createElement('textarea');
      ta.value = account;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    setAddressCopied(true);
    window.setTimeout(() => setAddressCopied(false), 2000);
  }

  /** Disconnect: revoke the app's account permission where the wallet
   *  supports it, then always clear local state — header back to Connect,
   *  balance back to ••••. A wallet that ignores revoke must not trap
   *  the user in a connected-looking session. */
  async function disconnect() {
    setShowWalletMenu(false);
    try {
      await disconnectWalletConnect();
      const provider = injectedProvider();
      if (provider) {
        await withTimeout(
          provider.request({
            method: 'wallet_revokePermissions',
            params: [{ eth_accounts: {} }],
          }) as Promise<unknown>,
          5_000,
          'wallet disconnect',
        ).catch(() => undefined);
      }
    } finally {
      setAccount(undefined);
      setBalance(undefined);
      setChosenStance(undefined);
      setTxError(undefined);
      setNotice('Wallet disconnected. Your balance is hidden again — connect to enter the tavern.');
    }
  }

  /** Eye button: userDecrypt own cUSDCMock balance with a signed permit. */
  async function peekBalance() {
    if (balanceBusy) return;
    if (!account) return connect();
    if (balance !== undefined) return setBalance(undefined);
    setBalanceBusy(true);
    setTxError(undefined);
    setPeekError('');
    // Every stage announces itself and has a timeout: a wallet or relayer
    // that never answers must surface a labelled error, never a silent
    // spinner (the OKX in-app browser froze exactly like that).
    setNotice('Preparing balance peek…');
    setProcessing({
      title: 'Peeking balance',
      steps: ['Preparing permit', 'Waiting for signature in your wallet', 'Decrypting balance'],
      step: 0,
      startedAt: Math.floor(Date.now() / 1000),
    });
    try {
      // The permit is EIP-712 with domain chainId 97 and signerAddress =
      // account. If the wallet switched chain or account after connect,
      // signing fails (or recovers to a different address) before the KMS
      // is ever contacted — so re-assert chain 97 and refresh the active
      // account right before signing, not just at connect time.
      await ensureBscTestnet();
      const provider = activeProvider();
      if (!provider) throw new Error('No wallet connected. Connect a wallet, then try again.');
      // eth_accounts first: re-requesting accounts on every peek can hang
      // silently in in-app wallet browsers even when already connected.
      let accounts = (await withTimeout(
        provider.request({ method: 'eth_accounts' }) as Promise<Address[]>,
        10_000,
        '[signer] wallet account check',
      ).catch(() => [] as Address[])) as Address[];
      if (!accounts[0]) {
        accounts = (await withTimeout(
          provider.request({ method: 'eth_requestAccounts' }) as Promise<Address[]>,
          30_000,
          '[signer] wallet account request',
        )) as Address[];
      }
      const signer = accounts[0];
      if (!signer) throw new Error('[signer] No account returned by wallet.');
      if (signer.toLowerCase() !== account.toLowerCase()) setAccount(signer);
      // Read-only eth_call over public RPCs with fallback — never the
      // wallet provider, never one endpoint. The wallet only signs the
      // permit below.
      const handle = await readBalanceHandle(signer);
      if (/^0x0+$/.test(handle)) {
        setBalance(0n);
        setNotice('No confidential balance yet — use the + faucet, then peek again.');
        return;
      }
      const fhevm = await withTimeout(getFhevm(), 30_000, '[KMS/relayer communication] FHE client init');
      const transportKeyPair = await withTimeout(
        fhevm.generateTransportKeyPair(),
        30_000,
        '[KMS/relayer communication] transport key generation',
      );
      setNotice('Waiting for wallet signature — approve the permit in your wallet…');
      setProcessing((p) => (p ? { ...p, step: 1 } : p));
      const signedPermit = await withTimeout(
        fhevm.signDecryptionPermit({
          contractAddresses: [C_USDC_MOCK],
          startTimestamp: Math.floor(Date.now() / 1000),
          durationSeconds: 86400, // permit duration must be whole days
          signerAddress: signer,
          signer: makeWalletClient(signer),
          transportKeyPair,
        }),
        90_000,
        '[signer] permit signature',
      );
      setNotice('Permit signed. Asking the KMS to decrypt your balance…');
      setProcessing((p) => (p ? { ...p, step: 2 } : p));
      const clear = await withTimeout(
        fhevm.decryptValue({
          encryptedValue: handle,
          contractAddress: C_USDC_MOCK,
          transportKeyPair,
          signedPermit,
        }),
        60_000,
        '[KMS/relayer communication] userDecrypt',
      );
      setBalance(BigInt(clear.value as bigint));
      setNotice('Balance revealed locally in your browser only. On-chain it stays ciphertext.');
    } catch (e) {
      // Name the failing stage honestly: signer/signature errors happen in
      // the wallet before any KMS call; only relayer/network failures are
      // KMS communication. The SDK's "not in the list of kms signers" here
      // means the permit signature recovered to a different address than
      // signerAddress (e.g. account switched in the wallet).
      const m = e instanceof Error ? e.message : String(e);
      const code = (e as { code?: number })?.code;
      setNotice('');
      // Labelled stage message in the popup error state — never a raw dump.
      if (/^\[(signer|signature|KMS)/.test(m)) {
        setPeekError(m);
      } else if (code === 4001 || /user rejected|user denied/i.test(m)) {
        setPeekError('[signer] Signature rejected in wallet. The KMS was never contacted.');
      } else if (/not in the list of kms signers|UnknownSigner/i.test(m)) {
        setPeekError(
          '[signature] Permit signature does not match the active wallet account. Reconnect the wallet, stay on BSC Testnet (97), and try again. This is not a KMS communication error.',
        );
      } else if (/chainId|chain.*mismatch|switch.*chain/i.test(m)) {
        setPeekError('[signer] Wallet is not on BSC Testnet (97). Switch chain and try again.');
      } else if (/fetch|network|relayer|timeout|HTTP|Failed to fetch/i.test(m)) {
        setPeekError('[KMS/relayer communication] The relayer did not answer cleanly. Check your connection and try again.');
      } else {
        // First line only, capped: no raw technical dump in front of judges.
        setPeekError(m.split('\n')[0].slice(0, 180));
      }
    } finally {
      setBalanceBusy(false);
      setProcessing(undefined); // closes on reveal and on labelled error alike
    }
  }

  /**
   * Faucet: mint USDCMock -> wrap into confidential cUSDCMock.
   * The wrapper approval is a one-time max approval on the testnet mock
   * (labelled as such), so later top-ups are just mint + wrap (2 clicks).
   */
  async function faucet() {
    if (!account) return connect();
    setBusy('faucet');
    setTxError(undefined);
    try {
      const wallet = makeWalletClient(account);
      const send = async (label: string, p: Promise<Hex>) => {
        const hash = await p;
        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        if (receipt.status !== 'success') throw new Error(`${label} reverted: ${hash}`);
        logTx(label, hash);
      };
      await send('Faucet mint USDCMock', wallet.writeContract({ address: USDC_MOCK, abi: usdcAbi, functionName: 'mint', args: [account, FAUCET_AMOUNT] }));
      const allowance = (await publicClient.readContract({
        address: USDC_MOCK,
        abi: usdcAbi,
        functionName: 'allowance',
        args: [account, C_USDC_MOCK],
      })) as bigint;
      if (allowance < FAUCET_AMOUNT) {
        await send(
          'Faucet approve wrapper (one-time max, testnet mock)',
          wallet.writeContract({ address: USDC_MOCK, abi: usdcAbi, functionName: 'approve', args: [C_USDC_MOCK, maxUint256] }),
        );
      }
      await send('Faucet wrap to cUSDCMock', wallet.writeContract({ address: C_USDC_MOCK, abi: tokenAbi, functionName: 'wrap', args: [account, FAUCET_AMOUNT] }));
      // Whole flow landed incl. wrap: onboarding panel has done its job.
      // A failed/cancelled step throws above and leaves the panel up.
      hideFaucetPanel();
      setBalance(undefined);
      setNotice('10 cUSDCMock wrapped into your confidential balance. Peek with the eye — BscScan only sees ciphertext.');
    } catch (e) {
      failTx(e, () => void faucet());
    } finally {
      setBusy('');
    }
  }

  async function ensureOperator(wallet: DuelWalletClient) {
    const isOp = (await publicClient.readContract({
      address: C_USDC_MOCK,
      abi: tokenAbi,
      functionName: 'isOperator',
      args: [account!, DUEL_ADDRESS],
    })) as boolean;
    if (!isOp) {
      const until = Math.floor(Date.now() / 1000) + 3600; // short 1h window
      const hash = await wallet.writeContract({
        address: C_USDC_MOCK,
        abi: tokenAbi,
        functionName: 'setOperator',
        args: [DUEL_ADDRESS, until],
      });
      await publicClient.waitForTransactionReceipt({ hash });
      logTx('setOperator (1h window)', hash);
    }
  }

  /** Stake input is bound to (token, duel): the token sees the duel as msg.sender. */
  async function encryptStake() {
    const fhevm = await getFhevm();
    return fhevm.encryptValue({
      value: { type: 'euint64', value: STAKE },
      contractAddress: C_USDC_MOCK,
      userAddress: DUEL_ADDRESS,
    });
  }

  async function createDuel() {
    if (!account) return connect();
    // One live duel at a time: a second Create tap while waiting for an
    // opponent or mid-duel must not fire another stake pull.
    if (
      duel &&
      duel.phase < 4 &&
      (duel.playerA.toLowerCase() === account.toLowerCase() ||
        duel.playerB.toLowerCase() === account.toLowerCase())
    ) {
      setNotice(`Duel #${duelId} is still running — finish it before creating another.`);
      return;
    }
    setBusy('create');
    setTxError(undefined);
    try {
      const wallet = makeWalletClient(account);
      await ensureOperator(wallet);
      startStage('encrypting');
      const enc = await encryptStake();
      startStage('submitting');
      const hash = await wallet.writeContract({
        address: DUEL_ADDRESS,
        abi: duelAbi,
        functionName: 'createDuel',
        args: [STAKE, enc.encryptedValue as Hex, enc.inputProof as Hex, 3600n, 3600n],
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') throw new Error(`createDuel reverted: ${hash}`);
      // Read the ID from the DuelCreated event in our own receipt — never
      // duelCount-1, which races if someone else creates a duel meanwhile.
      const created = parseEventLogs({ abi: duelAbi, eventName: 'DuelCreated', logs: receipt.logs });
      if (created.length === 0) throw new Error('DuelCreated event not found in receipt.');
      const id = String(created[0].args.id);
      logTx('Create duel (sealed stake pull)', hash, id);
      // Stake just locked: the peeked header balance is now stale, and a
      // revealed balance should never linger. Back to •••• until re-peek.
      setBalance(undefined);
      setDuelIdUrl(id);
      startStage('sealed');
      await refreshDuel(id);
      setNotice(`Duel #${id} created. Share the link (?duel=${id}) with your opponent — your stake is sealed and your balance is hidden again.`);
    } catch (e) {
      failTx(e, () => void createDuel());
    } finally {
      endStage();
      setBusy('');
    }
  }

  async function joinDuel() {
    if (!account) return connect();
    const id = duelId.trim();
    if (!/^\d+$/.test(id)) return setNotice('Enter a duel ID first.');
    setBusy('join');
    setTxError(undefined);
    try {
      // Fresh chain check before any stake pull: you can never join your
      // own duel or a duel you are already in, whatever the button state
      // or a stale screen says. Join is only for someone else's Open duel.
      const count = (await publicClient.readContract({
        address: DUEL_ADDRESS,
        abi: duelAbi,
        functionName: 'duelCount',
      })) as bigint;
      if (BigInt(id) >= count) {
        setDuel(undefined);
        setDuelLoadedId(undefined);
        setDuelNotFound(true);
        setNotice(`Duel #${id} not found — check the ID and try again.`);
        return;
      }
      const r = (await publicClient.readContract({
        address: DUEL_ADDRESS,
        abi: duelAbi,
        functionName: 'getDuel',
        args: [BigInt(id)],
      })) as unknown as [Address, Address, bigint, bigint, bigint, number, number, boolean, boolean, number];
      const phase = Number(r[5]);
      const me = account.toLowerCase();
      if (r[0].toLowerCase() === me || r[1].toLowerCase() === me) {
        await refreshDuel(id);
        setNotice(
          phase === 0 && r[0].toLowerCase() === me
            ? `Duel #${id} is your duel, waiting for an opponent — you cannot join your own duel. Share the link (?duel=${id}) instead.`
            : `You are already in duel #${id} — no need to join again.`,
        );
        return;
      }
      if (phase !== 0) {
        await refreshDuel(id);
        setNotice(`Duel #${id} is not open for joining anymore.`);
        return;
      }
      if (Number(r[3]) <= Math.floor(Date.now() / 1000)) {
        await refreshDuel(id);
        setNotice(`The join deadline for duel #${id} has passed — it can only be refunded now.`);
        return;
      }
      const wallet = makeWalletClient(account);
      await ensureOperator(wallet);
      startStage('encrypting');
      const enc = await encryptStake();
      startStage('submitting');
      const hash = await wallet.writeContract({
        address: DUEL_ADDRESS,
        abi: duelAbi,
        functionName: 'joinDuel',
        args: [BigInt(id), enc.encryptedValue as Hex, enc.inputProof as Hex],
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') throw new Error(`joinDuel reverted: ${hash}`);
      logTx('Join duel (sealed stake pull)', hash, id);
      setBalance(undefined); // stake locked — hide the now-stale peeked balance
      setDuelIdUrl(id);
      startStage('sealed');
      await refreshDuel(id);
      setNotice('Joined. Three rounds, stances encrypted, no peeking — your balance is hidden again.');
    } catch (e) {
      failTx(e, () => void joinDuel());
    } finally {
      endStage();
      setBusy('');
    }
  }

  async function submitStance(value: number) {
    if (!account || !duel) return;
    playPickSound(value);
    setChosenStance(value);
    setBusy('stance');
    setTxError(undefined);
    try {
      const wallet = makeWalletClient(account);
      const fhevm = await getFhevm();
      startStage('encrypting');
      const enc = await fhevm.encryptValue({
        value: { type: 'euint8', value },
        contractAddress: DUEL_ADDRESS,
        userAddress: account,
      });
      startStage('submitting');
      const hash = await wallet.writeContract({
        address: DUEL_ADDRESS,
        abi: duelAbi,
        functionName: 'submitStance',
        args: [BigInt(duelId), enc.encryptedValue as Hex, enc.inputProof as Hex],
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') throw new Error(`submitStance reverted: ${hash}`);
      logTx(`Submit stance round ${duel.currentRound + 1} (ciphertext)`, hash, duelId);
      startStage('sealed');
      await refreshDuel();
      setNotice('Stance sealed on-chain. Nobody can counter what nobody can read.');
    } catch (e) {
      failTx(e, () => void submitStance(value));
    } finally {
      endStage();
      setBusy('');
    }
  }

  /**
   * Seal -> publicDecrypt via relayer -> finalize with checkSignatures.
   * Runs automatically for a player when the duel reaches the final
   * phases, inside the same processing popup as the balance peek — the
   * result must never wait behind a "Reveal Final" button. The keeper
   * races this flow, so chain state is re-read before every tx and
   * after every failure: if the keeper sealed/finalized first, this
   * quietly shows the final result instead of a revert error.
   */
  async function sealAndFinalize() {
    if (!account) return connect();
    if (!/^\d+$/.test(duelId.trim()) || busy === 'finalize') return;
    setBusy('finalize');
    setTxError(undefined);
    setFinalizeError(undefined);
    setProcessing({
      title: 'Revealing result',
      steps: [
        'Sealing result on-chain',
        'Public-decrypting the result',
        'Finalizing payout — approve in your wallet',
      ],
      step: 0,
      startedAt: Math.floor(Date.now() / 1000),
    });
    const setStep = (step: number) => setProcessing((p) => (p ? { ...p, step } : p));
    try {
      let fresh = await refreshDuel(duelId);
      if (!fresh || fresh.phase === 4 || fresh.phase === 5) {
        setBalance(undefined);
        return; // already final — the result popup takes over
      }
      if (fresh.phase < 2) {
        setNotice('The duel is not ready to finalize yet.');
        return;
      }
      const wallet = makeWalletClient(account);
      if (fresh.phase === 2) {
        try {
          const hash = await wallet.writeContract({ address: DUEL_ADDRESS, abi: duelAbi, functionName: 'sealResult', args: [BigInt(duelId)] });
          const receipt = await publicClient.waitForTransactionReceipt({ hash });
          if (receipt.status !== 'success') throw new Error(`sealResult reverted: ${hash}`);
          logTx('Seal result (makePubliclyDecryptable)', hash, duelId);
        } catch (e) {
          fresh = await refreshDuel(duelId).catch(() => undefined);
          // Keeper sealed first: keep going. A wallet rejection is the
          // player's own choice, though — never prompt them again.
          if (!fresh || fresh.phase < 3 || /rejected|denied/i.test(errMsg(e))) throw e;
        }
        fresh = await refreshDuel(duelId);
        if (!fresh || fresh.phase === 4 || fresh.phase === 5) {
          setBalance(undefined);
          return;
        }
      }
      setStep(1);
      const fhevm = await getFhevm();
      const handle = (await publicClient.readContract({
        address: DUEL_ADDRESS,
        abi: duelAbi,
        functionName: 'resultHandle',
        args: [BigInt(duelId)],
      })) as Hex;
      setNotice('Asking the relayer to publicly decrypt the result handle…');
      let clear: number | undefined;
      let proof: Hex | undefined;
      for (let attempt = 1; attempt <= 10; attempt++) {
        try {
          const res = await fhevm.decryptPublicValuesWithSignatures({ encryptedValues: [handle] });
          clear = Number(res.clearValues[0].value as bigint);
          proof = res.checkSignaturesArgs.decryptionProof as Hex;
          break;
        } catch (e) {
          // Keeper may finalize while the relayer warms up — that is a
          // finished duel, not an error.
          fresh = await refreshDuel(duelId).catch(() => undefined);
          if (fresh && fresh.phase === 4) {
            setBalance(undefined);
            return;
          }
          if (attempt === 10) throw e;
          await new Promise((r) => setTimeout(r, 12000));
        }
      }
      setStep(2);
      fresh = await refreshDuel(duelId);
      if (!fresh || fresh.phase === 4 || fresh.phase === 5) {
        setBalance(undefined);
        return;
      }
      try {
        const hash = await wallet.writeContract({
          address: DUEL_ADDRESS,
          abi: duelAbi,
          functionName: 'finalizeDuel',
          args: [BigInt(duelId), clear!, proof!],
        });
        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        if (receipt.status !== 'success') throw new Error(`finalizeDuel reverted: ${hash}`);
        logTx('Finalize (FHE.checkSignatures + payout)', hash, duelId);
      } catch (e) {
        fresh = await refreshDuel(duelId).catch(() => undefined);
        if (!fresh || fresh.phase !== 4) throw e; // keeper finalized first
      }
      setBalance(undefined);
      await refreshDuel(duelId);
    } catch (e) {
      const fresh = await refreshDuel(duelId).catch(() => undefined);
      if (fresh && fresh.phase === 4) {
        setBalance(undefined);
        return; // final result popup, never a revert error on top of it
      }
      setFinalizeError(describeTxError(e));
    } finally {
      setBusy('');
      setProcessing(undefined);
    }
  }

  /** Exits: cancel (creator, Open), join timeout (Open, deadline passed),
   *  stance timeout (Active, round deadline passed -> seals the result). */
  async function exitDuel(kind: 'cancelDuel' | 'claimJoinTimeout' | 'claimStanceTimeout') {
    if (!account) return connect();
    if (!duel) return;
    setBusy(kind);
    setTxError(undefined);
    try {
      const wallet = makeWalletClient(account);
      const hash = await wallet.writeContract({ address: DUEL_ADDRESS, abi: duelAbi, functionName: kind, args: [BigInt(duelId)] });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') throw new Error(`${kind} reverted: ${hash}`);
      logTx(
        kind === 'cancelDuel' ? 'Cancel duel (stake refunded encrypted)' : kind === 'claimJoinTimeout' ? 'Claim join timeout (stake refunded encrypted)' : 'Claim stance timeout (result sealed)',
        hash,
        duelId,
      );
      setBalance(undefined);
      await refreshDuel();
      setNotice(
        kind === 'claimStanceTimeout'
          ? 'Stance timeout claimed. The result is sealed — the reveal popup opens by itself. No stance was opened.'
          : 'Duel refunded. Your stake returned encrypted to your cUSDCMock balance.',
      );
    } catch (e) {
      failTx(e, () => void exitDuel(kind));
    } finally {
      setBusy('');
    }
  }

  const isA = !!account && !!duel && account.toLowerCase() === duel.playerA.toLowerCase();
  const isB = !!account && !!duel && account.toLowerCase() === duel.playerB.toLowerCase();
  const mySubmitted = duel ? (isA ? duel.submittedA : isB ? duel.submittedB : false) : false;
  const finished = duel?.phase === 4;
  const duelMatchesInput = !!duel && duelLoadedId === duelId.trim();
  // Create locks while my displayed duel is Open/Active/sealing; frees
  // again once Finalized or Refunded. Spectating never locks it.
  const myDuelLive = duelMatchesInput && (isA || isB) && duel!.phase < 4;
  const myTurnToSubmit =
    duelMatchesInput && duel!.phase === 1 && (isA || isB) && !mySubmitted;
  const iWon = finished && ((isA && duel!.finalResult === 1) || (isB && duel!.finalResult === 2));
  const draw = finished && duel!.finalResult === 0;
  const iLost = finished && (isA || isB) && !draw && !iWon;
  // Honest result copy per outcome — the tavern never calls a draw a win.
  const resultCopy = draw
    ? 'Honours even, stakes returned. The veil keeps both secrets.'
    : iWon
      ? 'Your sealed stance prevailed. Stances remain sealed forever.'
      : iLost
        ? 'The veil favoured your opponent this time. Your stance stays sealed forever.'
        : duel && duel.finalResult === 1
          ? 'Player A takes the pot. Both stances remain sealed forever.'
          : 'Player B takes the pot. Both stances remain sealed forever.';
  const resultKind = draw ? 'draw' : iWon ? 'win' : iLost ? 'lose' : 'spectator';
  const showResultPopup = finished && resultPopupDismissedFor !== duelId;

  // Announcer calls the result once per duel when the popup appears.
  // Autoplay rules may block it without a recent click — that fails silently.
  useEffect(() => {
    if (!showResultPopup || resultKind === 'spectator') return;
    if (resultAudioPlayedFor.current === duelId) return;
    resultAudioPlayedFor.current = duelId;
    playAnnouncer(resultKind === 'win' ? '/audio/you-win.mp3' : resultKind === 'lose' ? '/audio/you-lose.mp3' : '/audio/draw.mp3');
  }, [showResultPopup, resultKind, duelId, playAnnouncer]);

  // Final result is a popup, never a button the player must find and
  // click (clicking late, after the keeper finalized, only reverted).
  // When a player's duel reaches the seal/finalize phases, the reveal
  // popup starts by itself; polling then swaps it for the result popup.
  useEffect(() => {
    if (!duelMatchesInput || !duel || (duel.phase !== 2 && duel.phase !== 3)) return;
    if (!account || !(isA || isB) || busy) return;
    if (finalizeDismissedFor === duelId) return;
    if (autoFinalizeAttemptedFor.current === duelId) return;
    autoFinalizeAttemptedFor.current = duelId;
    void sealAndFinalize();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [duelMatchesInput, duel, account, isA, isB, busy, duelId, finalizeDismissedFor]);

  // One popup at a time, final result first: any error/processing card
  // still open when the duel finalizes is cleared, never stacked on top
  // of YOU WIN / YOU LOSE / DRAW.
  useEffect(() => {
    if (!finished) return;
    setTxError(undefined);
    setPeekError('');
    setFinalizeError(undefined);
  }, [finished]);

  // Proof modal follows the duel being opened, read from contract events
  // on chain. Local browser txs for that duel that emit no duel event
  // (e.g. setOperator) ride along as a supplement; duel #1 is only the
  // labelled example when no duel is open.
  const chainProofTxs = chainProof && chainProof.id === duelId ? chainProof.txs : undefined;
  const localExtra = chainProofTxs
    ? txs.filter((t) => t.duelId === duelId && !chainProofTxs.some((c) => c.hash === t.hash))
    : [];
  const proofTxs = chainProofTxs
    ? [...chainProofTxs, ...localExtra.map((t) => ({ label: `${t.label} (this browser)`, hash: t.hash }))]
    : [...PROOF_TXS];

  const joinSecsLeft = duel ? Number(duel.joinDeadline) - now : 0;
  const roundSecsLeft = duel ? Number(duel.roundDeadline) - now : 0;
  // Join is only for someone else's Open duel that I have not entered.
  // My own waiting duel (or any duel I am already in) locks the button
  // with a status label — clicking Join on your own duel only errors.
  const inThisDuel = duelMatchesInput && (isA || isB);
  const joinOpenForMe = duelMatchesInput && duel!.phase === 0 && !inThisDuel && joinSecsLeft > 0;
  const joinLabel =
    busy === 'join'
      ? 'Joining…'
      : inThisDuel
        ? isA && duel!.phase === 0
          ? 'YOUR DUEL · WAITING FOR OPPONENT'
          : 'YOU ARE IN THIS DUEL'
        : duelMatchesInput && duel!.phase === 0 && joinSecsLeft <= 0
          ? 'JOIN DEADLINE PASSED'
          : duelMatchesInput && duel!.phase !== 0
            ? 'DUEL NOT OPEN'
            : 'JOIN DUEL →';
  const fmtLeft = (s: number) => (s <= 0 ? 'passed' : s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m left` : s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s left` : `${s}s left`);

  const closeOnboard = () => {
    localStorage.setItem(ONBOARD_KEY, '1');
    setShowOnboard(false);
  };

  // Processing popup: detailed stages for the balance peek, a labelled
  // waiting card for other wallet/tx flows. Closes itself when work ends.
  const BUSY_LABELS: Record<string, { title: string; step: string }> = {
    faucet: { title: 'Faucet', step: 'Waiting for wallet — mint, approve, wrap' },
    create: { title: 'Creating duel', step: 'Encrypting stake and waiting for wallet' },
    join: { title: 'Joining duel', step: 'Encrypting stake and waiting for wallet' },
    stance: { title: 'Sealing stance', step: 'Encrypting stance and waiting for wallet' },
    finalize: { title: 'Revealing result', step: 'Sealing, public-decrypting, finalizing' },
    cancelDuel: { title: 'Cancelling duel', step: 'Waiting for wallet' },
    claimJoinTimeout: { title: 'Claiming timeout', step: 'Waiting for wallet' },
    claimStanceTimeout: { title: 'Claiming timeout', step: 'Waiting for wallet' },
  };
  const activeProcessing =
    processing ??
    (busy
      ? {
          title: BUSY_LABELS[busy]?.title ?? 'Processing',
          steps: [BUSY_LABELS[busy]?.step ?? 'Waiting for wallet'],
          step: 0,
          startedAt: busySince || now,
        }
      : undefined);

  return (
    <div className="page">
      <header className="topbar">
        <div className="brand">
          <img className="brand-logo" src="/logo-veil-duel.png" alt="Veil Duel logo" width={48} height={48} />
          <div className="brand-text">
            <strong>VEIL DUEL</strong>
            <small>CONFIDENTIAL DUEL</small>
          </div>
        </div>
        <nav className="topnav">
          <button type="button" onClick={() => setShowOnboard(true)}>How It Works</button>
          <a href="#arena">Duels</a>
          <a href="https://github.com/Beny25/veil-duel" target="_blank" rel="noreferrer">Docs</a>
        </nav>
        <div className="top-actions">
          <span className="pill network-pill" title="BSC Testnet, chain 97">⬢ <span className="network-name">BSC Testnet</span> <b>97</b></span>
          <button type="button" className="icon-btn" title="How it works" aria-label="How it works" onClick={() => setShowOnboard(true)}>?</button>
          <span className="pill balance-pill">
            <span className="coin" aria-hidden="true">C</span>
            <span className="balance-token">cUSDCMock</span>
            <b key={balance === undefined ? 'hidden' : String(balance)} className="balance-value">{balance === undefined ? '••••' : fmtCusd(balance)}</b>
            <button
              type="button"
              className="eye"
              title="Peek your own balance (userDecrypt permit)"
              aria-label={balance === undefined ? 'Peek your own cUSDCMock balance' : 'Hide your cUSDCMock balance'}
              onClick={peekBalance}
              disabled={balanceBusy}
              aria-busy={balanceBusy}
            >
              {balanceBusy ? (
                <span className="eye-spinner" aria-hidden="true" />
              ) : (
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" />
                  <circle cx="12" cy="12" r="3" />
                  {balance !== undefined && <path d="M4 4l16 16" />}
                </svg>
              )}
            </button>
            <button
              type="button"
              className="plus"
              title="Faucet: mint + wrap 10 cUSDCMock (one-time max approval on the testnet mock, then 2 clicks)"
              aria-label="Faucet: mint and wrap 10 cUSDCMock"
              onClick={faucet}
              disabled={busy === 'faucet'}
            >
              {busy === 'faucet' ? '…' : '+'}
            </button>
          </span>
          {account ? (
            <span className="wallet-menu-wrap">
              <button
                type="button"
                className="pill wallet-pill"
                title={`Connected: ${account}`}
                aria-label={`Wallet connected: ${short(account)}. Open wallet menu`}
                aria-haspopup="menu"
                aria-expanded={showWalletMenu}
                onClick={() => setShowWalletMenu((v) => !v)}
              >
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h12A2.5 2.5 0 0 1 20 7.5v9A2.5 2.5 0 0 1 17.5 19h-12A2.5 2.5 0 0 1 3 16.5Z" />
                  <path d="M3 9h13.5A2.5 2.5 0 0 1 19 11.5v1A2.5 2.5 0 0 1 16.5 15H3" />
                  <circle cx="16" cy="13.25" r="0.6" fill="currentColor" />
                </svg>
                <span className="wallet-address">{short(account)}</span>
              </button>
              {showWalletMenu && (
                <>
                  <button
                    type="button"
                    className="wallet-menu-backdrop"
                    aria-label="Close wallet menu"
                    onClick={() => setShowWalletMenu(false)}
                  />
                  <div className="wallet-menu" role="menu" aria-label="Wallet">
                    <div className="wallet-menu-head">
                      <span className="wallet-menu-dot" aria-hidden="true" />
                      <div>
                        <strong>Connected</strong>
                        <small>BSC Testnet · Chain 97</small>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="wallet-menu-address"
                      title="Copy address"
                      onClick={copyAddress}
                    >
                      <span>{account}</span>
                      <b>{addressCopied ? 'Copied ✓' : 'Copy'}</b>
                    </button>
                    <a
                      className="wallet-menu-link"
                      href={`${EXPLORER}/address/${account}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      View on BscScan ↗
                    </a>
                    <button type="button" className="wallet-menu-disconnect" onClick={disconnect}>
                      Disconnect
                    </button>
                  </div>
                </>
              )}
            </span>
          ) : (
            <button
              type="button"
              className="wallet-btn"
              title="Connect Wallet"
              aria-label="Connect Wallet"
              onClick={connect}
            >
              <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h12A2.5 2.5 0 0 1 20 7.5v9A2.5 2.5 0 0 1 17.5 19h-12A2.5 2.5 0 0 1 3 16.5Z" />
                <path d="M3 9h13.5A2.5 2.5 0 0 1 19 11.5v1A2.5 2.5 0 0 1 16.5 15H3" />
                <circle cx="16" cy="13.25" r="0.6" fill="currentColor" />
              </svg>
              <span className="wallet-label">Connect Wallet</span>
            </button>
          )}
        </div>
      </header>

      <section className="hero">
        <h1>VEIL DUEL</h1>
        <p className="tagline">Confidential P2P stake settlement. One reveal.</p>
        <p className="sub">BNB Chain <span>•</span> Zama FHEVM</p>
      </section>

      {notice && <div className="banner notice">{notice}</div>}

      <main className="grid" id="arena">
        <aside className="card how-card">
          <h2>HOW IT WORKS</h2>
          <p className="muted center">Confidential stake settlement · 3 fog-of-war rounds · Zama FHE</p>
          <div className="step">
            <h3>1. SEALED STAKES</h3>
            <p>Both parties lock equal cUSDCMock (ERC-7984) stakes. Transfers, balances, and payout stay encrypted on BNB Chain Testnet via Zama FHE — nobody can inspect what actually moved.</p>
            <span className="chip">🔒 euint64 Locked • Ciphertext</span>
          </div>
          <div className="step">
            <h3>2. 3-ROUND FOG-OF-WAR</h3>
            <p>Secretly select your stance per round. Moves are encrypted locally before submission. No commit-reveal delay, no AFK griefing.</p>
            <span className="chip">🔒 euint8 Moves Encrypted</span>
          </div>
          <div className="step">
            <h3>3. SINGLE FINALIZATION</h3>
            <p>Matches resolve homomorphically on-chain. Only the final result is decrypted via publicDecrypt. Stances, score, and payout stay encrypted.</p>
            <span className="chip">🔒 1x Final Decryption • Anti-Replay</span>
          </div>
          <button type="button" className="verified-pill" onClick={() => setShowProof(true)}>
            ⛨ Verified on-chain • FHE.checkSignatures
          </button>
        </aside>

        <section className="card arena">
          {showFaucetPanel && (
            <div className="faucet-panel">
              <button
                type="button"
                className="faucet-panel-close"
                aria-label="Dismiss test tokens panel"
                onClick={hideFaucetPanel}
              >
                ×
              </button>
              <div className="faucet-panel-text">
                <strong>Need test tokens?</strong>
                <span>Get 10 cUSDCMock to start your duel.</span>
                <small>Testnet only · No real funds</small>
              </div>
              <button
                type="button"
                className="faucet-panel-btn"
                onClick={faucet}
                disabled={busy === 'faucet'}
              >
                {busy === 'faucet' ? '…' : '+ Get Tokens'}
              </button>
            </div>
          )}
          <button
            type="button"
            className="icon-btn sound-btn"
            title={soundOn ? 'Mute stance announcer' : 'Unmute stance announcer'}
            aria-label={soundOn ? 'Mute stance announcer' : 'Unmute stance announcer'}
            aria-pressed={soundOn}
            onClick={toggleSound}
          >
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5H4Z" />
              {soundOn ? (
                <>
                  <path d="M15.5 9.2a4 4 0 0 1 0 5.6" />
                  <path d="M18 6.8a7.4 7.4 0 0 1 0 10.4" />
                </>
              ) : (
                <>
                  <path d="M15.5 9.5l5 5" />
                  <path d="M20.5 9.5l-5 5" />
                </>
              )}
            </svg>
          </button>
          <span className="chip center-chip">🔒 ENCRYPTED DUEL{duelId ? ` #${duelId}` : ''}</span>
          <div className="versus">
            <div className="fighter">
              <div className="avatar">♟</div>
              <strong>{isB ? 'OPPONENT' : 'YOU'}</strong>
              <small>{duel ? short(duel.playerA) : account ? short(account) : 'Connect wallet'}</small>
              <div className="stake-box">🔒 Stake <b>••••</b> cUSDCMock<span className="chip">Encrypted</span></div>
            </div>
            <div className={`vs ${duel && duel.phase === 0 ? 'waiting' : ''}`}>VS</div>
            <div className="fighter">
              <div className={`avatar ${duel && duel.phase === 0 ? 'waiting' : ''}`}>♟</div>
              <strong>{isB ? 'YOU' : 'OPPONENT'}</strong>
              <small>{duel && duel.playerB !== '0x0000000000000000000000000000000000000000' ? short(duel.playerB) : 'Searching…'}</small>
              <div className="stake-box">🔒 Stake <b>••••</b> cUSDCMock<span className="chip">Encrypted</span></div>
            </div>
          </div>

          <div className="rounds">
            {[0, 1, 2].map((r) => {
              const done = !!duel && (duel.phase > 1 || duel.currentRound > r);
              const current = !!duel && duel.phase === 1 && duel.currentRound === r;
              return (
                <div key={r} className={`round ${current ? 'current' : ''} ${done ? 'done' : ''}`}>
                  <span>{done ? '⛨' : '🔒'}</span>
                  <strong>ROUND {r + 1}</strong>
                  <small>{done ? 'Sealed' : current ? 'Your move' : 'Locked'}</small>
                </div>
              );
            })}
          </div>
          <p className="muted center">
            {duelNotFound
              ? `Duel #${duelId} has not been created yet.`
              : duel
                ? `Phase: ${PHASES[duel.phase]}${duel.phase === 1 ? ` • Round ${duel.currentRound + 1}/3 • A ${duel.submittedA ? 'sealed' : 'thinking'} • B ${duel.submittedB ? 'sealed' : 'thinking'}` : ''}`
                : 'Moves encrypted • Results revealed only at finalization'}
          </p>

          {duelNotFound && (
            <div className="result not-found">
              <p className="result-kicker">— DUEL NOT FOUND —</p>
              <p className="muted">No duel #{duelId} on-chain yet. Create one below, or check the ID and try again.</p>
            </div>
          )}

          {stage !== 'idle' && (
            <div className="progress">
              {(['encrypting', 'submitting', 'sealed'] as Stage[]).map((s, i) => {
                const order = ['encrypting', 'submitting', 'sealed'];
                const active = order.indexOf(stage) >= i;
                return (
                  <span key={s} className={active ? 'on' : ''}>
                    {s === 'encrypting' ? 'Encrypting locally' : s === 'submitting' ? 'Submitting ciphertext' : 'Sealed on-chain'}
                    {stage === s && s !== 'sealed' ? ` (${stageSecs}s)` : ''}
                  </span>
                );
              })}
              <small>Encryption via the Zama relayer can take 20–40s. Honest waiting, no fake spinner.</small>
            </div>
          )}

          {finished ? (
            <div className="result">
              <p className="result-kicker">— RESULT UNSEALED —</p>
              <h2 className="result-title">{draw ? 'DRAW' : iWon ? 'YOU WIN' : isA || isB ? 'YOU LOSE' : duel!.finalResult === 1 ? 'PLAYER A WINS' : 'PLAYER B WINS'}</h2>
              <p className="muted">{resultCopy}</p>
              <div className="payout-box">
                <span>🔒 Encrypted Payout</span>
                <b>••••••••</b>
                <small>HIDDEN BY FHE — peek with the eye above</small>
              </div>
              <button type="button" className="verified-pill sheen-once" onClick={() => setShowProof(true)}>
                ⛨ Verified on-chain • FHE.checkSignatures
              </button>
              <p className="claim-note">Payout stays encrypted in your cUSDCMock balance</p>
            </div>
          ) : duel && duel.phase === 1 && roundSecsLeft <= 0 ? (
            <div className="deadline-passed">
              <strong>DEADLINE PASSED</strong>
              <p className="muted small">Round {duel.currentRound + 1} is closed — stance buttons are gone so nobody pays gas for a revert. Claim the stance timeout below to seal the result.</p>
            </div>
          ) : myTurnToSubmit && roundSecsLeft > 0 ? (
            <div className="stance-panel" aria-label={`Choose your stance for round ${duel!.currentRound + 1}`}>
              <p className="stance-prompt">YOUR MOVE · ROUND {duel!.currentRound + 1}</p>
              <div className="stances">
                {STANCES.map((s, i) => (
                  <button key={s.value} type="button" style={{ animationDelay: `${i * 90}ms` }} className={`stance ${chosenStance === s.value && busy === 'stance' ? 'chosen' : ''}`} disabled={busy === 'stance'} onClick={() => submitStance(s.value)}>
                    <span className="glyph">{s.glyph}</span>
                    <strong>{s.name.toUpperCase()}</strong>
                    <small>{s.beats} • FHE encrypted euint8</small>
                  </button>
                ))}
              </div>
            </div>
          ) : duelMatchesInput && duel!.phase === 1 && (isA || isB) && mySubmitted ? (
            <div className="deadline-passed stance-waiting">
              <strong>STANCE SEALED</strong>
              <p className="muted small">Your round {duel!.currentRound + 1} move is encrypted on-chain. Waiting for your opponent.</p>
            </div>
          ) : duelMatchesInput && duel!.phase === 1 && !account && roundSecsLeft > 0 ? (
            <div className="deadline-passed stance-waiting">
              <strong>CONNECT WALLET TO PLAY</strong>
              <p className="muted small">This duel is active. Connect the player wallet and your Strike / Guard / Feint cards will appear here.</p>
              <button type="button" className="btn-gold small" onClick={connect}>CONNECT WALLET</button>
            </div>
          ) : duel && (duel.phase === 2 || duel.phase === 3) ? (
            (isA || isB) && finalizeDismissedFor !== duelId ? (
              <div className="deadline-passed stance-waiting" role="status">
                <strong>REVEALING RESULT</strong>
                <p className="muted small">All rounds are sealed. The result opens by itself — sealing, public-decrypting, finalizing. No button to hunt for.</p>
              </div>
            ) : (
              <button type="button" className="btn-gold wide" disabled={busy === 'finalize'} onClick={sealAndFinalize}>
                {busy === 'finalize' ? 'Sealing → publicDecrypt → finalizing…' : 'REVEAL RESULT'}
              </button>
            )
          ) : duel && duel.phase === 5 ? (
            <div className="result">
              <p className="result-kicker">— DUEL REFUNDED —</p>
              <p className="muted">The stake returned encrypted to the creator. The tavern takes nothing.</p>
            </div>
          ) : null}

          {duel && duel.phase === 0 && (
            <div className="exit-row">
              <span className="muted small">Waiting for an opponent • join deadline {fmtLeft(joinSecsLeft)}</span>
              {isA && (
                <button type="button" className="btn-ghost" disabled={!!busy} onClick={() => exitDuel('cancelDuel')}>
                  {busy === 'cancelDuel' ? 'Cancelling…' : 'CANCEL DUEL'}
                </button>
              )}
              {joinSecsLeft <= 0 && (
                <button type="button" className="btn-ghost" disabled={!!busy} onClick={() => exitDuel('claimJoinTimeout')}>
                  {busy === 'claimJoinTimeout' ? 'Claiming…' : 'CLAIM JOIN TIMEOUT'}
                </button>
              )}
            </div>
          )}
          {duel && duel.phase === 1 && (
            <div className="exit-row">
              <span className="muted small">Round {duel.currentRound + 1} deadline {fmtLeft(roundSecsLeft)}</span>
              {roundSecsLeft <= 0 && (
                <button type="button" className="btn-ghost" disabled={!!busy} onClick={() => exitDuel('claimStanceTimeout')}>
                  {busy === 'claimStanceTimeout' ? 'Claiming…' : 'CLAIM STANCE TIMEOUT'}
                </button>
              )}
            </div>
          )}

          <div className="actions">
            <button
              type="button"
              className="btn-gold"
              disabled={!!busy || myDuelLive}
              title={myDuelLive ? 'Finish your current duel first' : undefined}
              onClick={createDuel}
            >
              {busy === 'create'
                ? 'Creating…'
                : myDuelLive
                  ? duel!.phase === 0
                    ? `WAITING FOR OPPONENT · DUEL #${duelId}`
                    : `DUEL #${duelId} IN PROGRESS`
                  : 'CREATE DUEL +'}
            </button>
            <div className="join-box">
              <input value={duelId} onChange={(e) => setDuelIdUrl(e.target.value.replace(/[^0-9]/g, ''))} placeholder="Duel ID" inputMode="numeric" />
              <button
                type="button"
                className="btn-ghost"
                disabled={!!busy}
                onClick={() => {
                  setDuelIdUrl(duelId.trim());
                  refreshDuel().catch((e) => failTx(e, () => void refreshDuel().catch(() => undefined)));
                }}
              >
                Load
              </button>
              <button
                type="button"
                className="btn-ghost join-btn"
                disabled={!!busy || !joinOpenForMe}
                title={
                  inThisDuel
                    ? 'This is your duel — share the link with your opponent instead'
                    : joinOpenForMe
                      ? undefined
                      : 'Load an open duel from another player first'
                }
                onClick={joinDuel}
              >
                {joinLabel}
              </button>
            </div>
          </div>
          <p className="muted center small">Stake tier: 1 cUSDCMock each • Operator window: 1 hour • Testnet only, no real funds</p>

          {showResultPopup && (
            <div
              className={`result-popup-backdrop ${resultKind}`}
              role="dialog"
              aria-modal="false"
              aria-label={`Duel result: ${draw ? 'Draw' : iWon ? 'You win' : iLost ? 'You lose' : 'Finished'}`}
              onClick={() => setResultPopupDismissedFor(duelId)}
            >
              <div className={`result-popup ${resultKind}`} onClick={(e) => e.stopPropagation()}>
                {resultKind === 'win' &&
                  Array.from({ length: 18 }, (_, i) => {
                    const angle = (i / 18) * Math.PI * 2;
                    const dist = 90 + ((i * 37) % 70);
                    return (
                      <span
                        key={i}
                        className="burst-particle"
                        style={
                          {
                            '--bx': `${Math.cos(angle) * dist}px`,
                            '--by': `${Math.sin(angle) * dist}px`,
                            animationDelay: `${(i % 6) * 60}ms`,
                          } as React.CSSProperties
                        }
                      />
                    );
                  })}
                {resultKind === 'lose' ? (
                  <>
                    <span className="veil-panel left" />
                    <span className="veil-panel right" />
                  </>
                ) : (
                  <>
                    <span className="veil-open left" />
                    <span className="veil-open right" />
                  </>
                )}
                {resultKind === 'draw' && (
                  <>
                    <span className="draw-half left">♟</span>
                    <span className="draw-half right">♟</span>
                  </>
                )}
                <p className="result-kicker">— RESULT UNSEALED —</p>
                <h2 className="result-popup-title">
                  {draw ? 'DRAW' : iWon ? 'YOU WIN' : iLost ? 'YOU LOSE' : duel!.finalResult === 1 ? 'PLAYER A WINS' : 'PLAYER B WINS'}
                </h2>
                <p className="muted">{resultCopy}</p>
                <div className="result-popup-actions">
                  <button
                    type="button"
                    className="btn-gold"
                    onClick={() => {
                      setResultPopupDismissedFor(duelId);
                      setShowProof(true);
                    }}
                  >
                    ⛨ Verified on-chain
                  </button>
                  <button type="button" className="btn-ghost" onClick={() => setResultPopupDismissedFor(duelId)}>
                    Close
                  </button>
                </div>
              </div>
            </div>
          )}
        </section>

        <aside className="card privacy-card">
          <h2>PRIVACY STATUS</h2>
          {[
            ['👁', 'Stance', 'Hidden'],
            ['▥', 'Score', 'Hidden'],
            ['◎', 'Payout', 'Hidden'],
            ['⛨', 'Result', finished ? 'Revealed once' : 'Sealed'],
          ].map(([icon, label, value]) => (
            <div className="privacy-row" key={label}>
              <span className="privacy-icon">{icon}</span>
              <span>{label}</span>
              <span className={`tag ${value === 'Sealed' || value === 'Revealed once' ? 'gold' : ''}`}>{value}</span>
            </div>
          ))}
          <div className="tier-box">
            <small>TIER 1</small>
            <div>
              <span className="coin">C</span>
              <div>
                <strong>cUSDCMock</strong>
                <small>ERC-7984 • Confidential Token</small>
              </div>
              <b>••••</b>
            </div>
            <small>🔒 Encrypted via Zama FHE</small>
          </div>
          <h3 className="tx-title">YOUR TRANSACTIONS</h3>
          {txs.length === 0 ? (
            <p className="muted small">No transactions yet in this browser. Faucet, create, and stance txs will appear here with BscScan links.</p>
          ) : (
            txs.map((t) => (
              <a key={t.hash} className="tx-row" href={`${EXPLORER}/tx/${t.hash}`} target="_blank" rel="noreferrer">
                <span>{t.label}</span>
                <code>{short(t.hash)}</code>
              </a>
            ))
          )}
        </aside>
      </main>

      <footer>
        <span>GitHub: <a href="https://github.com/Beny25/veil-duel" target="_blank" rel="noreferrer">Beny25/veil-duel</a></span>
        <span>X: <a href="https://x.com/Alidepok1" target="_blank" rel="noreferrer">@Alidepok1</a></span>
        <span>BNB Chain Privacy Hackathon • Zama Track</span>
        <span className="motto">Big dreams, small balance, heavy creativity. Humble in words, serious in code.</span>
      </footer>

      {activeProcessing && !showResultPopup && (
        <div className="processing-backdrop" role="status" aria-live="polite">
          <div className="processing-card">
            <div className="veil-spinner">
              <img src="/logo-veil-duel.png" alt="" width={52} height={52} />
            </div>
            <h3>{activeProcessing.title}</h3>
            <ol className="processing-steps">
              {activeProcessing.steps.map((s, i) => (
                <li key={s} className={i < activeProcessing.step ? 'done' : i === activeProcessing.step ? 'active' : ''}>
                  <span className="processing-dot" aria-hidden="true" />
                  {s}
                </li>
              ))}
            </ol>
            <p className="processing-elapsed">{Math.max(0, now - activeProcessing.startedAt)}s</p>
          </div>
        </div>
      )}

      {peekError && !activeProcessing && !showResultPopup && (
        <div className="processing-backdrop processing-error-backdrop" role="alertdialog" aria-label="Balance peek failed">
          <div className="processing-card processing-error">
            <div className="veil-spinner veil-error">
              <img src="/logo-veil-duel.png" alt="" width={52} height={52} />
            </div>
            <h3>Balance peek failed</h3>
            <p className="processing-error-msg">{peekError}</p>
            <div className="processing-actions">
              <button
                type="button"
                className="btn-gold"
                onClick={() => {
                  setPeekError('');
                  void peekBalance();
                }}
              >
                Try Again
              </button>
              <button type="button" className="btn-ghost" onClick={() => setPeekError('')}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {finalizeError && !activeProcessing && !showResultPopup && !peekError && (
        <div className="processing-backdrop processing-error-backdrop" role="alertdialog" aria-label="Result reveal failed">
          <div className="processing-card processing-error">
            <div className="veil-spinner veil-error">
              <img src="/logo-veil-duel.png" alt="" width={52} height={52} />
            </div>
            <h3>Result reveal failed</h3>
            <p className="processing-error-msg">{finalizeError.message}</p>
            {finalizeError.hash && (
              <p className="processing-error-hash">
                <a href={`${EXPLORER}/tx/${finalizeError.hash}`} target="_blank" rel="noreferrer">
                  {short(finalizeError.hash)} ↗ BscScan
                </a>
              </p>
            )}
            <div className="processing-actions">
              <button
                type="button"
                className="btn-gold"
                onClick={() => {
                  setFinalizeError(undefined);
                  setFinalizeDismissedFor(undefined);
                  void sealAndFinalize();
                }}
              >
                Try Again
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  setFinalizeError(undefined);
                  setFinalizeDismissedFor(duelId);
                }}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {txError && !activeProcessing && !showResultPopup && !peekError && !finalizeError && (
        <div className="processing-backdrop processing-error-backdrop" role="alertdialog" aria-label="Transaction failed">
          <div className="processing-card processing-error">
            <div className="veil-spinner veil-error">
              <img src="/logo-veil-duel.png" alt="" width={52} height={52} />
            </div>
            <h3>Transaction failed</h3>
            <p className="processing-error-msg">{txError.message}</p>
            {txError.hash && (
              <p className="processing-error-hash">
                <a href={`${EXPLORER}/tx/${txError.hash}`} target="_blank" rel="noreferrer">
                  {short(txError.hash)} ↗ BscScan
                </a>
              </p>
            )}
            <div className="processing-actions">
              <button
                type="button"
                className="btn-gold"
                onClick={() => {
                  const retry = txRetry.current;
                  setTxError(undefined);
                  retry?.();
                }}
              >
                Try Again
              </button>
              <button type="button" className="btn-ghost" onClick={() => setTxError(undefined)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {showOnboard && (
        <div className="modal-backdrop" onClick={closeOnboard}>
          <div className="modal onboard" onClick={(e) => e.stopPropagation()}>
            <button type="button" className="skip" onClick={closeOnboard}>Skip</button>
            <h2>HOW IT WORKS</h2>
            <p className="muted center">Confidential stake settlement · 3 fog-of-war rounds · Zama FHE</p>
            <div className="step">
              <h3>01 · SEALED STAKES</h3>
              <p>Confidential P2P stake settlement: both parties lock equal cUSDCMock (ERC-7984) stakes via operator. Transfers, balances, and payout stay encrypted on BSC Testnet (97); the FHE key check runs through Sepolia.</p>
            </div>
            <div className="step">
              <h3>02 · 3-ROUND FOG-OF-WAR</h3>
              <p>Pick Strike / Guard / Feint (euint8) each round. No two-step commit-reveal, so no AFK drama.</p>
            </div>
            <div className="step">
              <h3>03 · SINGLE FINALIZATION</h3>
              <p>All rounds are computed in FHE; the result opens once after round 3 via makePubliclyDecryptable → publicDecrypt → checkSignatures (anti-replay).</p>
            </div>
            <button type="button" className="btn-gold wide" onClick={closeOnboard}>ENTER TAVERN →</button>
          </div>
        </div>
      )}

      {showProof && (
        <div className="modal-backdrop" onClick={() => setShowProof(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <button type="button" className="skip" onClick={() => setShowProof(false)}>Close</button>
            <h2>VERIFIED ON-CHAIN</h2>
            <p className="muted center">FHE.checkSignatures • BSC Testnet (97) • duel contract {short(DUEL_ADDRESS)}</p>
            <p className="small">
              {chainProofTxs
                ? `Proof for duel #${duelId}, read live from contract events on BSC Testnet — every player's txs, keeper included, whoever's browser opens it. Stake and stance inputs are ciphertext; only the final result was ever publicly decrypted.`
                : proofBusy
                  ? `Reading duel #${duelId} events from chain…`
                  : proofError
                    ? `Could not read duel #${duelId} events from the public RPC right now. Showing the labelled duel #1 example instead — close and reopen to retry.`
                    : 'Example proof from duel #1 (played end-to-end on testnet). Open a duel and this modal follows that duel instead. Open any tx: stake and stance inputs are ciphertext, and only the final result was ever publicly decrypted.'}
            </p>
            {proofTxs.map((t) => (
              <a key={t.hash} className="tx-row" href={`${EXPLORER}/tx/${t.hash}`} target="_blank" rel="noreferrer">
                <span>{t.label}</span>
                <code>{short(t.hash)}</code>
              </a>
            ))}
            <a className="tx-row" href={`${EXPLORER}/address/${DUEL_ADDRESS}`} target="_blank" rel="noreferrer">
              <span>Duel contract</span>
              <code>{short(DUEL_ADDRESS)}</code>
            </a>
          </div>
        </div>
      )}
    </div>
  );
}
