# Veil Duel

**Confidential P2P stake settlement on BNB Chain.**

*Confidential stakes, encrypted stances, one reveal* — built with
[Zama FHEVM](https://docs.zama.org) for the BNB Privacy Hackathon
(Zama track: Confidential Onchain Finance).

Veil Duel is a settlement primitive for two-party stakes. Two parties
lock equal stakes in a confidential ERC-7984 token; the stakes that
actually move, both balances, and the eventual payout are ciphertext
on-chain. The outcome is resolved by three fog-of-war rounds of
encrypted stances (`euint8`), computed homomorphically — the duel is
the resolution mechanism, not a game bolted onto FHE. At the end,
exactly one value is revealed: who won. Payouts settle confidentially
to both parties (the loser receives an encrypted zero, so transaction
shapes stay uniform), and the stances are never opened, even after
settlement.

Why this breaks if the data were public: visible stances can be
counter-picked before the round closes, and visible balances/payouts
let anyone inspect exactly how much each party staked and received.
Confidentiality is not decoration here — it is what makes the
settlement fair.

Two players walk into the tavern, stake the same public tier, and let
the veil keep the rest. The tavern takes nothing.

## How it works

1. **Stake under the veil.** Both players stake the same public tier
   (demo: 1 cUSDCMock) via ERC-7984 confidential transfers. Balances,
   effective stakes, and payouts stay encrypted. The tier itself is public
   by design — equal encrypted stakes cannot be proven without revealing
   amounts, and a public tier prevents dust-stake griefing.
2. **Three encrypted rounds.** Each round, both players submit an encrypted
   stance (`euint8`: rock / paper / scissors). The contract resolves the
   round homomorphically; the score stays encrypted. There is no decryption
   mid-duel, and no early stop that could leak information.
3. **Seal.** Anyone can call `sealResult`. Only the final result handle
   (draw / A wins / B wins) becomes publicly decryptable, and the encrypted
   payouts are computed and locked *before* the result is revealed.
4. **One reveal.** The result is decrypted off-chain through the Zama
   relayer (`publicDecrypt`), then `finalizeDuel` verifies the proof
   on-chain with `FHE.checkSignatures` before trusting the cleartext, and
   pays out confidentially to both players (the loser receives an encrypted
   zero, so transaction shapes stay uniform). Finalization is one-shot:
   replaying it reverts.

Honest exits are built in, because a fair game needs a fair door: creator cancel while open, join timeout, and
stance timeout (which still goes through seal → decrypt → finalize, so
stances are never opened). If either side's effective stake falls short of
the tier, both effective stakes are refunded regardless of the result.
The contract owner can only pause new duels and transfer ownership — the
owner cannot touch stakes or payouts.

## Live on BSC testnet (chain 97)

| Item | Value |
|---|---|
| `SealedStakeDuel` contract | `0x39472d920cf991358c2cdde02785286161a6f4d4` |
| Deploy tx | `0x8c809d1a07db95d60f76afaec521d8728840b031f3b0d176b4c91781b301f498` |
| Confidential token | cUSDCMock `0xbD875FBC6048461f703691793049Da082CeF9e78` |
| Duel #1 create / join | `0x8a673fd49da61d91d7792a4aa744e25f5ebed8e633883997f6f7492a06554a24` / `0xdaa3e9a7cef5f232ed9c4403312d4ec79e0d6ae1697dbd2d547350dcac07c7e5` |
| Duel #1 seal / finalize | `0xea32758d76e8a6ea8cd035fb24b78005b35abf4798ef0d5c42904c63c662dae0` / `0x3e2886d93213c979bb03fb5411ca525a61dc01d896684f42d2b5820afb731853` |

Duels **#0 through #11** (12 duels) have already run end-to-end on BSC testnet with
real encrypted stakes, stances, and payouts — draws, wins, and losses
alike. Local tests: **13/13 passing**. The contract source is verified
on Sourcify with an **exact match** (creation + runtime), so judges can
audit exactly what is deployed.

> **Honest note on the token:** the official confidential token on BSC
> testnet today is **cUSDCMock**, not cUSDT — no official cUSDT wrapper
> exists there yet. The contract is token-agnostic (any ERC-7984 token via
> constructor), and the demo is labelled cUSDCMock as-is.

## Confidentiality matrix

| Value | On-chain form | Who can decrypt |
|---|---|---|
| Stake transfer | ERC-7984 ciphertext | Nobody (contract computes on it) |
| Token balance | ERC-7984 ciphertext | Owner only, via EIP-712 `userDecrypt` permit |
| Effective stake locked | Ciphertext | Nobody |
| Stance per round (`euint8`) | Ciphertext | Nobody — never revealed, even after settlement |
| Running score | Ciphertext | Nobody |
| Payout | ERC-7984 ciphertext | Nobody (lands in the encrypted balance) |
| Final result (draw / A / B) | Ciphertext until seal | Public, once, via `publicDecrypt` + `FHE.checkSignatures` |
| Stake tier, player addresses, timing | Public | Everyone — honest limit, see below |

Honest limit: the stake **tier** is public and equal for both sides,
so the nominal tier amount is known. What stays private is the actual
transfer, each party's balance, the effective stake that landed, the
stances, the score, and the payout. Equal encrypted stakes cannot be
proven without revealing amounts, and a public tier prevents
dust-stake griefing.

## Threat model & mainnet readiness

- **Metadata is public.** Addresses, duel timing, and the stake tier
  are visible on-chain; only values and stances are encrypted. Veil
  Duel does not claim anonymity.
- **The keeper is a demo opponent, not part of the protocol.**
  Settlement is permissionless: anyone can seal and finalize, and
  cancel/timeout exits are in the contract. If the keeper stops, open
  duels still resolve or refund by timeout — no funds depend on it.
- **Owner is narrow.** The contract owner can only pause new duels and
  transfer ownership; stakes and payouts are unreachable by the owner.
- **Testnet token honesty.** The demo settles in cUSDCMock because no
  official cUSDT wrapper exists on BSC testnet yet. The contract is
  token-agnostic (any ERC-7984 via constructor).
- **Before mainnet:** official confidential stablecoin, independent
  audit, and selective disclosure so an auditor could verify total
  payout without seeing stances (roadmap, not built).

## Judge quickstart (60 seconds)

1. Open https://veil-duel-wheat.vercel.app/ and connect a BSC testnet
   (chain 97) wallet.
2. Click **+ Get Tokens** — 10 cUSDCMock, wrapped confidentially.
3. Peek your balance with the eye button (owner-only `userDecrypt`;
   BscScan only ever sees ciphertext).
4. Create a duel — the keeper auto-accepts within about a minute.
5. Pick Strike / Guard / Feint for three rounds; the result popup
   appears on its own. Open **Verified on-chain** for per-duel proof.

## Run it

Requires Node.js ≥ 22.23.4.

```bash
npm install
npm run compile
npm test          # 13/13 local tests
```

Deploy and play a full duel on BSC testnet (testnet-only wallet, funded
from the official tBNB faucet — never use a mainnet key):

```bash
cp .env.example .env   # fill in your TESTNET-ONLY values
node --env-file=.env scripts/duel-testnet.ts
```

The script deploys `SealedStakeDuel`, wraps cUSDCMock for two testnet
accounts, plays three encrypted rounds, seals, decrypts via the Zama
relayer, and finalizes on-chain.

## Web demo (premium tavern UI)

**Live demo: https://veil-duel-wheat.vercel.app/** (OG embed included,
so the link previews properly on X, Telegram, and Discord.)

The demo frontend lives in [`web/`](web/) — Vite + React, deployed to
Vercel as a static site (root directory `web`). Connect a BSC testnet
wallet, faucet-wrap 10 cUSDCMock in one click, peek your own encrypted
balance with the eye button (`userDecrypt` permit — BscScan only ever
sees ciphertext), create or join a duel, submit encrypted stances with
an honest Encrypting → Submitting → Sealed progress, then seal →
`publicDecrypt` → finalize.

Judge-facing details, because a demo should prove itself:

- **Proof follows the duel you open.** The "Verified on-chain" modal
  reads the contract's events for that duel id straight from the chain,
  so opening `?duel=5` from any browser shows every transaction of duel
  #5 — including the keeper's — with BscScan links. Nothing depends on
  the browser that played it.
- **Shareable duel links.** `?duel=<id>` loads that duel directly and
  survives refresh; typing a new id updates the URL. A duel that does
  not exist says "Duel not found" instead of offering buttons that
  would revert, and a round past its deadline shows "Deadline Passed"
  instead of a stance picker that would fail.
- **Balance re-hides itself.** After a stake locks (and after faucet,
  finalize, or cancel), the header balance returns to `••••` — an
  opened balance never sits on screen stale. Click the eye to peek
  again; the blur-to-sharp decrypt is the money shot.
- **Arcade soul, tavern skin.** Light CSS animations (veil breathing
  while you wait, stance sealing in, gold sheen on the Verified pill),
  an announcer that calls *"You pick Strike!"* when you choose, and a
  Street-Fighter-style **YOU WIN / YOU LOSE / DRAW** popup at the final
  reveal — the deciding moment gets the biggest stage. Mute toggle in
  the arena corner; `prefers-reduced-motion` is respected.
- **COOP/COEP headers** (`vercel.json`) make the page cross-origin
  isolated, opening the door to multi-threaded FHEVM WASM.

```bash
cd web
npm install
npm run build   # production build
npm run dev     # local dev
```

## The keeper is always at the bar

A keeper bot watches the contract around the clock. Create a duel and
the keeper's testnet wallet ("Tester") auto-accepts within about a
minute, stakes the same tier, plays all three rounds with **random
stances** — it cannot see yours, they are ciphertext — then seals and
finalizes. Judges never wait for an opponent, and nobody's stance is
ever opened: win or lose, you never learn what the other side picked.
That is the point of the veil.

- **Demo video:** https://youtu.be/5035shqN-0Y — *Veil Duel Demo —
  Only the Winner Is Revealed | BNB Chain x Zama FHEVM*
- **X thread:** https://x.com/Alidepok1/status/2137207264746323996

## Docs

- [`docs/DUEL-DESIGN.md`](docs/DUEL-DESIGN.md) — state machine, payout and
  timeout design
- [`docs/DUEL-REPORT.md`](docs/DUEL-REPORT.md) — build + on-chain evidence
- [`docs/STAGE0-REPORT.md`](docs/STAGE0-REPORT.md) — platform verification
  (public decryption pattern, BSC testnet support)

Built on the official
[zama-ai/fhevm-hardhat-template](https://github.com/zama-ai/fhevm-hardhat-template)
(`@fhevm/solidity` 0.14.9).

---

Big dreams, small balance, heavy creativity.
Humble in words, serious in code.

- GitHub: [@Beny25](https://github.com/Beny25)
- X: [@Alidepok1](https://x.com/Alidepok1)
